const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Readable } = require('stream');

const app = express();
const E = process.env;
const FOLDER = E.MEDIA_FOLDER || 'Memories';
const BACKUP = 'drive-studio-master-backup.json';
const CAP = 14 * 1024 ** 3;
const API = 'https://www.googleapis.com/drive/v3';
let state = { master: null, accounts: {}, media: [], logs: [], savedAt: null };
const sessions = new Map(), pending = new Map(), tokens = new Map();

app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e.message);
  if (!res.headersSent) res.status(500).json({ error: e.message });
});
const log = m => { state.logs.unshift(new Date().toISOString() + ' ' + m); state.logs.length = Math.min(state.logs.length, 100); };
const session = req => sessions.get((/sid=(\w+)/.exec(req.headers.cookie || '') || [])[1]);
const need = admin => (req, res, next) => {
  const s = session(req);
  if (!s || (admin && s !== 'admin')) return res.status(401).json({ error: 'Please sign in' });
  next();
};
const same = (a, b) => crypto.timingSafeEqual(
  crypto.createHash('sha256').update(String(a)).digest(),
  crypto.createHash('sha256').update(String(b)).digest());

const key = () => {
  if (!E.TOKEN_KEY) throw new Error('Set TOKEN_KEY in Render');
  return crypto.createHash('sha256').update(E.TOKEN_KEY).digest();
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
async function sync(email) {
  const { storageQuota: s } = await drive(email, '/about?fields=storageQuota');
  let q = "trashed=false and (mimeType contains 'image/' or mimeType contains 'video/')";
  let folders = [];
  if (FOLDER !== '*') folders = await list(email, `trashed=false and mimeType='application/vnd.google-apps.folder' and name='${FOLDER.replace(/'/g, "\\'")}'`, 'id');
  let files = [];
  if (FOLDER === '*') files = await list(email, q, 'id,name,mimeType,size,createdTime,webViewLink');
  for (const f of folders) files = files.concat(await list(email, `${q} and '${f.id}' in parents`, 'id,name,mimeType,size,createdTime,webViewLink'));
  Object.assign(state.accounts[email], { used: Number(s.usage || 0), limit: Number(s.limit || 0), count: files.length });
  state.media = state.media.filter(m => m.email !== email)
    .concat(files.map(f => ({ ...f, email })))
    .sort((a, b) => b.createdTime.localeCompare(a.createdTime));
  log(`Synced ${email}: ${files.length} items`);
}

const findBackup = async email => (await list(email, `name='${BACKUP}' and trashed=false`, 'id'))[0];
async function backup() {
  const m = state.master;
  if (!m) throw new Error('Connect a master account first');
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
  state.media = state.media.concat((b.media || []).filter(x => !have.has(x.email + x.id)));
  state.savedAt = b.savedAt;
  log('Restored from backup');
}

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/api/login', (req, res) => {
  const { user = '', password = '', viewer, code = '' } = req.body;
  let role = 'viewer';
  if (viewer) {
    if (E.FRIENDS_CODE && !same(code, E.FRIENDS_CODE)) return res.status(401).json({ error: 'Wrong friends code' });
  } else {
    if (!E.ADMIN_PASSWORD) return res.status(500).json({ error: 'Set ADMIN_PASSWORD in Render' });
    if (!same(user, E.ADMIN_USER || 'admin') || !same(password, E.ADMIN_PASSWORD)) return res.status(401).json({ error: 'Wrong username or password' });
    role = 'admin';
  }
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.set(sid, role);
  res.cookie('sid', sid, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 7 * 864e5 });
  res.json({ role });
});
app.post('/api/logout', (req, res) => { res.clearCookie('sid'); res.json({}); });

app.get('/api/data', need(), (req, res) => {
  const admin = session(req) === 'admin';
  res.json({
    role: session(req), folder: FOLDER, media: state.media,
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
  if (state.master) await backup();
  res.redirect('/#accounts');
}));

app.post('/api/sync', need(true), wrap(async (req, res) => {
  for (const email of Object.keys(state.accounts)) await sync(email).catch(e => log(e.message));
  if (state.master) await backup();
  res.json({});
}));
app.post('/api/backup', need(true), wrap(async (req, res) => { await backup(); res.json({}); }));
app.post('/api/restore', need(true), wrap(async (req, res) => { await restore(); res.json({}); }));

app.get('/media/:email/:id/:kind', need(), wrap(async (req, res) => {
  const { email, id, kind } = req.params;
  const item = state.media.find(m => m.email === email && m.id === id);
  if (!item) return res.sendStatus(404);
  let url = `${API}/files/${id}?alt=media`;
  if (kind === 'thumb') {
    const { thumbnailLink } = await drive(email, `/files/${id}?fields=thumbnailLink`);
    if (!thumbnailLink) return res.sendStatus(404);
    url = thumbnailLink.replace(/=s\d+$/, '=s500');
  }
  const headers = { Authorization: 'Bearer ' + await access(email) };
  if (req.headers.range) headers.Range = req.headers.range;
  const r = await fetch(url, { headers });
  res.status(r.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges'])
    if (r.headers.get(h)) res.set(h, r.headers.get(h));
  if (req.query.dl) res.attachment(item.name);
  const body = Readable.fromWeb(r.body);
  body.on('error', () => res.destroy());
  res.on('close', () => body.destroy());
  body.pipe(res);
}));

app.listen(E.PORT || 3000, () => console.log('Drive Studio running'));
