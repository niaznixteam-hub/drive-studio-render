const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');

const app = express();
const E = process.env;
const FOLDER = E.MEDIA_FOLDER || '*';
const BACKUP = 'drive-studio-master-backup.json';
const API = 'https://www.googleapis.com/drive/v3';
let state = { master: null, accounts: {}, media: [], logs: [], savedAt: null, info: {}, faces: {}, people: [] };
const pending = new Map(), tokens = new Map(), links = new Map(), thumbs = new Map();

app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e.message);
  if (!res.headersSent) res.status(500).json({ error: e.message });
});
const log = m => { state.logs.unshift(new Date().toISOString() + ' ' + m); state.logs = state.logs.slice(0, 100); };
// Signed cookies keep people signed in after sleep or redeploy
const sign = v => crypto.createHmac('sha256', E.TOKEN_KEY || E.ADMIN_PASSWORD || 'unset').update(v).digest('hex');
const role = req => {
  const [, r, exp, mac] = /sid=(admin|viewer)\.(\d+)\.([a-f0-9]{64})/.exec(req.headers.cookie || '') || [];
  if (r && Number(exp) > Date.now() && same(mac, sign(r + '.' + exp))) return r;
};
const shareKey = (email, id) => sign('share|' + email + '|' + id);
const need = admin => (req, res, next) => {
  if (!role(req) || (admin && role(req) !== 'admin')) return res.status(401).json({ error: 'Please sign in' });
  next();
};
const hash = v => crypto.createHash('sha256').update(String(v)).digest();
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));
const key = () => {
  if (!E.TOKEN_KEY) throw new Error('Set TOKEN_KEY in Render');
  return hash(E.TOKEN_KEY);
};
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(text), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}
function unseal(s) {
  const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString();
}

async function oauth(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: E.GOOGLE_CLIENT_ID, client_secret: E.GOOGLE_CLIENT_SECRET, ...params })
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error_description || d.error);
  return d;
}
async function access(email) {
  const c = tokens.get(email);
  if (c && c.exp > Date.now()) return c.token;
  const a = state.accounts[email];
  if (!a) throw new Error('Unknown account');
  const d = await oauth({ grant_type: 'refresh_token', refresh_token: unseal(a.refresh) });
  tokens.set(email, { token: d.access_token, exp: Date.now() + (d.expires_in - 60) * 1000 });
  return d.access_token;
}
async function drive(email, url, opts = {}) {
  const r = await fetch(url.startsWith('http') ? url : API + url, {
    ...opts, headers: { ...opts.headers, Authorization: 'Bearer ' + await access(email) }
  });
  if (!r.ok) throw new Error('Drive error ' + r.status + ' for ' + email);
  return r.json();
}
async function list(email, q, fields) {
  let files = [], page = '';
  do {
    const d = await drive(email, '/files?' + new URLSearchParams({ q, pageSize: 1000, pageToken: page, fields: `nextPageToken,files(${fields})` }));
    files = files.concat(d.files); page = d.nextPageToken || '';
  } while (page);
  return files;
}
// Real capture time: camera data first, then the date in the file name
function takenAt(exif, name) {
  const m = /^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)/.exec(exif || '');
  if (m) return `${m[1]}-${m[2]}-${m[3]}T${m[4]}`;
  const n = /(20\d\d)[-_]?(0[1-9]|1[0-2])[-_]?(0[1-9]|[12]\d|3[01])(?:[-_ ]([01]\d|2[0-3])([0-5]\d)([0-5]\d))?/.exec(name);
  if (n) return `${n[1]}-${n[2]}-${n[3]}T${n[4] || '12'}:${n[5] || '00'}:${n[6] || '00'}`;
}
// Read date and location from inside the photo when Drive has none (open-source exifr)
async function readExif(email, files) {
  const exifr = require('exifr');
  const todo = files.filter(f => f.mimeType.startsWith('image/') && !(f.imageMediaMetadata?.time && f.imageMediaMetadata?.location));
  const known = new Map(state.media.filter(m => m.email === email && m.exif).map(m => [m.id, m.exif]));
  let next = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    while (next < todo.length) {
      const f = todo[next++];
      let x = known.get(f.id);
      if (!x) {
        try {
          const r = await fetch(`${API}/files/${f.id}?alt=media`, { headers: { Authorization: 'Bearer ' + await access(email), Range: 'bytes=0-262143' } });
          if (!r.ok) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          const d = await exifr.parse(buf, { gps: true, reviveValues: false }).catch(() => null);
          x = { time: d?.DateTimeOriginal, gps: d?.latitude ? [d.latitude, d.longitude] : undefined };
        } catch { continue; }
      }
      f.exif = x;
    }
  }));
}
async function sync(email) {
  const { storageQuota: s } = await drive(email, '/about?fields=storageQuota');
  Object.assign(state.accounts[email], { used: Number(s.usage || 0), limit: Number(s.limit || 0) });
  let files = [];
  if (email !== state.master) {
    const q = "trashed=false and (mimeType contains 'image/' or mimeType contains 'video/')";
    const fields = 'id,name,mimeType,size,createdTime,webViewLink,thumbnailLink,imageMediaMetadata(time,location)';
    if (FOLDER === '*') files = await list(email, q, fields);
    else {
      const folders = await list(email, `trashed=false and mimeType='application/vnd.google-apps.folder' and name='${FOLDER.replace(/'/g, "\\'")}'`, 'id');
      for (const f of folders) files = files.concat(await list(email, `${q} and '${f.id}' in parents`, fields));
    }
  }
  await readExif(email, files);
  files = files.map(({ thumbnailLink, imageMediaMetadata: meta, ...f }) => {
    f.createdTime = takenAt(meta?.time || f.exif?.time, f.name) || f.createdTime;
    if (meta?.location) f.gps = [meta.location.latitude, meta.location.longitude];
    else if (f.exif?.gps) f.gps = f.exif.gps;
    if (thumbnailLink) links.set(email + f.id, thumbnailLink);
    return { ...f, email };
  });
  state.accounts[email].count = files.length;
  state.media = state.media.filter(m => m.email !== email).concat(files)
    .sort((a, b) => b.createdTime.localeCompare(a.createdTime));
  log(`Synced ${email}: ${files.length} items`);
}

const findBackup = async email => (await list(email, `name='${BACKUP}' and trashed=false`, 'id'))[0];
async function backup() {
  const m = state.master;
  if (!m) return;
  let f = await findBackup(m);
  if (!f) f = await drive(m, '/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: BACKUP }) });
  state.savedAt = new Date().toISOString();
  await drive(m, `https://www.googleapis.com/upload/drive/v3/files/${f.id}?uploadType=media`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state)
  });
}
async function restore() {
  const m = state.master;
  const f = m && await findBackup(m);
  if (!f) return;
  const b = await drive(m, `/files/${f.id}?alt=media`);
  state.accounts = { ...b.accounts, ...state.accounts };
  const have = new Set(state.media.map(x => x.email + x.id));
  state.media = state.media.concat((b.media || []).filter(x => !have.has(x.email + x.id) && x.email !== m));
  state.savedAt = b.savedAt;
  state.info = { ...b.info, ...state.info };
  state.faces = { ...b.faces, ...state.faces };
  if (!state.people.length) state.people = b.people || [];
  log('Restored from backup');
}

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/api/login', (req, res) => {
  const { user = '', password = '', viewer, code = '' } = req.body;
  let r = 'viewer';
  if (viewer) {
    if (E.FRIENDS_CODE && !same(code, E.FRIENDS_CODE)) return res.status(401).json({ error: 'Wrong friends code' });
  } else {
    if (!E.ADMIN_PASSWORD) return res.status(500).json({ error: 'Set ADMIN_PASSWORD in Render' });
    if (!same(user, E.ADMIN_USER || 'admin') || !same(password, E.ADMIN_PASSWORD)) return res.status(401).json({ error: 'Wrong username or password' });
    r = 'admin';
    backup().catch(e => log(e.message));
  }
  const body = r + '.' + (Date.now() + 30 * 864e5);
  const sid = body + '.' + sign(body);
  res.cookie('sid', sid, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 30 * 864e5 });
  res.json({ role: r });
});
app.post('/api/logout', (req, res) => { res.clearCookie('sid'); res.json({}); });

app.get('/api/data', need(), (req, res) => {
  const admin = role(req) === 'admin';
  res.json({
    role: role(req), folder: FOLDER,
    media: state.media.map(m => {
      const i = state.info[m.name] || {};
      const found = (state.faces[m.email + m.id] || []).map(f => match(f.d)?.name).filter(Boolean);
      return { ...m, createdTime: i.t ? new Date(i.t * 1000).toISOString() : m.createdTime, gps: i.g || m.gps, people: [...new Set([...(i.p || []), ...found])] };
    }).sort((a, b) => b.createdTime.localeCompare(a.createdTime)),
    master: admin ? state.master : null, savedAt: admin ? state.savedAt : null, logs: admin ? state.logs : [],
    accounts: admin ? Object.entries(state.accounts).map(([email, { refresh, ...a }]) => ({ email, ...a })) : []
  });
});

const redirect = req => `${E.APP_URL || req.protocol + '://' + req.get('host')}/oauth/callback`;
app.get('/oauth/start', need(true), (req, res) => {
  if (!E.GOOGLE_CLIENT_ID || !E.GOOGLE_CLIENT_SECRET) return res.status(500).send('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET');
  const nonce = crypto.randomBytes(16).toString('hex');
  pending.set(nonce, req.query.master === '1');
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
    client_id: E.GOOGLE_CLIENT_ID, redirect_uri: redirect(req), response_type: 'code', state: nonce,
    access_type: 'offline', prompt: 'consent select_account',
    scope: 'openid email https://www.googleapis.com/auth/drive'
  }));
});
app.get('/oauth/callback', wrap(async (req, res) => {
  const { code, state: nonce } = req.query;
  if (!code || !pending.has(nonce)) return res.redirect('/#accounts');
  const isMaster = pending.get(nonce);
  pending.delete(nonce);
  const d = await oauth({ grant_type: 'authorization_code', code, redirect_uri: redirect(req) });
  const me = await (await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: 'Bearer ' + d.access_token } })).json();
  state.accounts[me.email] = { refresh: seal(d.refresh_token) };
  tokens.delete(me.email);
  if (isMaster) { state.master = me.email; await restore(); }
  await sync(me.email);
  await backup();
  res.redirect('/#accounts');
}));

app.post('/api/remove', need(true), wrap(async (req, res) => {
  const { email } = req.body;
  if (!state.accounts[email]) return res.status(404).json({ error: 'Account not found' });
  delete state.accounts[email];
  tokens.delete(email);
  state.media = state.media.filter(m => m.email !== email);
  for (const k of thumbs.keys()) if (k.startsWith(email)) thumbs.delete(k);
  log('Removed ' + email);
  if (state.master === email) state.master = null;
  else await backup();
  res.json({});
}));
app.post('/api/sync', need(true), wrap(async (req, res) => {
  await Promise.all(Object.keys(state.accounts).map(e => sync(e).catch(x => log(x.message))));
  await backup();
  res.json({});
}));
app.post('/api/backup', need(true), wrap(async (req, res) => {
  if (!state.master) throw new Error('Connect a master account first');
  await backup();
  res.json({});
}));
app.post('/api/restore', need(true), wrap(async (req, res) => { await restore(); res.json({}); }));

// Real date, place and tagged names from a Google Takeout export
app.post('/api/info', need(true), wrap(async (req, res) => {
  for (const x of req.body.items || []) state.info[x.n] = { t: x.t, g: x.g, p: x.p };
  if (req.body.last) await backup();
  res.json({ matched: state.media.filter(m => state.info[m.name]).length });
}));
// Faces are found in the admin's browser; only numbers describing them are stored
const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
const match = d => {
  let best, near = 0.52;
  for (const p of state.people) { const x = distance(p.d, d); if (x < near) { near = x; best = p; } }
  return best;
};
app.get('/api/faces', need(true), (req, res) => res.json({ faces: state.faces, people: state.people }));
app.post('/api/faces', need(true), wrap(async (req, res) => {
  Object.assign(state.faces, req.body.faces);
  if (req.body.last) await backup();
  res.json({});
}));
app.post('/api/person', need(true), wrap(async (req, res) => {
  const { name, ds = [] } = req.body;
  state.people = state.people.filter(p => ds.every(d => distance(p.d, d) >= 0.3));
  if (name) for (const d of ds.slice(0, 12)) state.people.push({ name: String(name).trim().slice(0, 40), d });
  await backup();
  res.json({});
}));
app.get('/api/share', need(), (req, res) => {
  const { email, id } = req.query;
  res.json({ url: '/share.html?' + new URLSearchParams({ email, id, k: shareKey(email, id) }) });
});
const allowed = (req, res, next) =>
  role(req) || same(req.query.k || '', shareKey(req.params.email, req.params.id)) ? next() : res.sendStatus(401);
app.get('/media/:email/:id/:kind', allowed, wrap(async (req, res) => {
  const { email, id, kind } = req.params;
  const item = state.media.find(m => m.email === email && m.id === id);
  if (!item) return res.sendStatus(404);
  res.set('Cache-Control', 'private, max-age=86400');
  const auth = async () => ({ Authorization: 'Bearer ' + await access(email) });

  if (kind === 'thumb') {
    const k = email + id;
    const size = req.query.big ? 1024 : 400;
    let hit = thumbs.get(k + size);
    if (!hit) {
      const get = async url => fetch(url.replace(/=s\d+$/, '=s' + size), { headers: await auth() });
      let r = links.has(k) && await get(links.get(k));
      if (!r || !r.ok) {
        const { thumbnailLink } = await drive(email, `/files/${id}?fields=thumbnailLink`);
        if (!thumbnailLink) return res.set('Cache-Control', 'no-store').sendStatus(404);
        links.set(k, thumbnailLink);
        r = await get(thumbnailLink);
      }
      if (!r.ok) return res.set('Cache-Control', 'no-store').sendStatus(r.status);
      hit = { type: r.headers.get('content-type'), body: Buffer.from(await r.arrayBuffer()) };
      thumbs.set(k + size, hit);
      if (thumbs.size > 1500) thumbs.delete(thumbs.keys().next().value);
    }
    return res.type(hit.type).send(hit.body);
  }

  const headers = await auth();
  if (req.headers.range) headers.Range = req.headers.range;
  const r = await fetch(`${API}/files/${id}?alt=media`, { headers });
  if (!r.ok) res.set('Cache-Control', 'no-store');
  res.status(r.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges'])
    if (r.headers.get(h)) res.set(h, r.headers.get(h));
  if (req.query.dl) res.attachment(item.name);
  const body = Readable.fromWeb(r.body);
  body.on('error', () => res.destroy());
  res.on('close', () => body.destroy());
  body.pipe(res);
}));

require('./transfer')(app, need, { state: () => state, list, drive, seal, unseal, log, backup });
require('./reels')(app, need, { state: () => state, list, drive, access, sync, restore, log });
// Stay awake on Render
if (E.RENDER_EXTERNAL_URL) setInterval(() => fetch(E.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 10 * 60000);
app.listen(E.PORT || 3000, () => console.log('Drive Studio running'));
