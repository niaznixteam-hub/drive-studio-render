const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const E = process.env;
const DRIVE = 'https://www.googleapis.com/drive/v3';
const PICKER = 'https://photospicker.googleapis.com/v1';
const PHOTOS = 'https://photoslibrary.googleapis.com/v1';
const SCOPES = {
  'src-drive': 'drive.readonly', 'src-photos': 'photospicker.mediaitems.readonly',
  'dst-drive': 'drive.file', 'dst-photos': 'photoslibrary.appendonly'
};

module.exports = (app, need, core) => {
  const sides = {}, pending = new Map();
  let job = null, session = null;

  // Sign-ins and progress are kept encrypted in the master Drive
  const STORE = 'drive-studio-transfer.json';
  let saved = {}, writing = Promise.resolve(), loadedFor = null;
  const find = async m => (await core.list(m, `name='${STORE}' and trashed=false`, 'id'))[0];

  function persist() {
    writing = writing.then(async () => {
      const m = core.state().master;
      if (!m) return;
      if (job) saved = { ...saved, running: job.running && !job.stop, done: job.items.filter(i => i.status === 'done' || i.status === 'skipped').map(i => i.id) };
      const data = core.seal(JSON.stringify({ ...saved, sides, session }));
      let f = await find(m);
      if (!f) f = await core.drive(m, '/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: STORE }) });
      await core.drive(m, `https://www.googleapis.com/upload/drive/v3/files/${f.id}?uploadType=media`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data })
      });
    }).catch(e => core.log('Transfer backup failed: ' + e.message));
    return writing;
  }

  async function begin(ids, all) {
    const { src, dst } = sides;
    if (!src || !dst) throw new Error('Sign in to both sides');
    if (job?.running) throw new Error('A transfer is already running');
    let items;
    if (src.kind === 'photos') {
      if (!session) throw new Error('Choose photos first');
      items = await pickedFiles(src);
    } else {
      if (!all && !ids?.length) ({ ids, all } = saved);
      const want = new Set(ids);
      items = (await driveFiles(src)).filter(f => all || want.has(f.id));
    }
    if (!items.length) throw new Error('Nothing selected');
    // Keep Google Photos' real capture date for each selected file
    const info = core.state().info;
    for (const f of items) if (f.taken) info[f.name] = { ...info[f.name], t: Math.floor(Date.parse(f.taken) / 1000) };
    core.backup().catch(e => core.log(e.message));
    const route = `${src.email}>${dst.email}:${dst.kind}`;
    const before = new Set(saved.route === route ? saved.done : []);
    saved = { route, ids, all, done: [...before] };
    job = { running: true, scanning: true, items: items.map(f => ({ ...f, status: before.has(f.id) ? 'skipped' : 'waiting' })) };
    persist();
    run(src, dst);
  }

  async function resume() {
    const m = core.state().master;
    if (!m || m === loadedFor) return;
    loadedFor = m;
    try {
      const f = await find(m);
      if (!f) return void persist();
      const { data } = await core.drive(m, `/files/${f.id}?alt=media`);
      const { sides: old, session: oldSession, ...rest } = JSON.parse(core.unseal(data));
      if (job?.running) return;
      saved = rest;
      if (!sides.src && !sides.dst) { Object.assign(sides, old); session = oldSession; }
      if (rest.running) await begin(rest.ids, rest.all);
    } catch (e) {
      core.log('Transfer could not resume, choose files and press Start: ' + e.message);
    }
  }
  setInterval(resume, 15000).unref();

  async function token(body) {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: E.GOOGLE_CLIENT_ID, client_secret: E.GOOGLE_CLIENT_SECRET, ...body })
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error_description || d.error);
    return d;
  }
  async function access(s) {
    if (s.exp < Date.now()) {
      const d = await token({ grant_type: 'refresh_token', refresh_token: s.refresh });
      s.access = d.access_token;
      s.exp = Date.now() + (d.expires_in - 60) * 1000;
    }
    return s.access;
  }
  async function call(s, url, opts = {}) {
    const r = await fetch(url, { signal: AbortSignal.timeout(10 * 60000), ...opts, headers: { ...opts.headers, Authorization: 'Bearer ' + await access(s) } });
    if (!r.ok) throw new Error(`Google ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  }
  const json = async (s, url, opts) => (await call(s, url, opts)).json();
  const post = (s, url, body) => json(s, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  async function driveFiles(s) {
    let out = [], page = '';
    do {
      const d = await json(s, `${DRIVE}/files?` + new URLSearchParams({
        q: "trashed=false and (mimeType contains 'image/' or mimeType contains 'video/')",
        pageSize: 1000, pageToken: page, fields: 'nextPageToken,files(id,name,mimeType)'
      }));
      out = out.concat(d.files); page = d.nextPageToken || '';
    } while (page);
    return out.map(f => ({ id: f.id, name: f.name, type: f.mimeType, url: `${DRIVE}/files/${f.id}?alt=media` }));
  }
  async function pickedFiles(s) {
    let out = [], page = '';
    do {
      const d = await json(s, `${PICKER}/mediaItems?` + new URLSearchParams({ sessionId: session, pageSize: 100, pageToken: page }));
      out = out.concat(d.mediaItems || []); page = d.nextPageToken || '';
    } while (page);
    return out.map(({ id, createTime, mediaFile: m }) => ({
      id, taken: createTime, name: m.filename, type: m.mimeType, key: look(m.filename, m.mediaFileMetadata), url: m.baseUrl + (m.mimeType.startsWith('video/') ? '=dv' : '=d')
    }));
  }

  const mark = id => crypto.createHash('sha1').update(id).digest('hex');

  const look = (name, m) => m?.width && m?.height &&
    `${name}|${Math.min(m.width, m.height)}x${Math.max(m.width, m.height)}`;

  async function existing(dst) {
    const done = { ids: new Set(), sums: new Set(), looks: new Set() };
    let page = '';
    do {
      const d = await json(dst, `${DRIVE}/files?` + new URLSearchParams({
        q: 'trashed=false', pageSize: 1000, pageToken: page, fields: 'nextPageToken,files(name,md5Checksum,appProperties,imageMediaMetadata(width,height),videoMediaMetadata(width,height))'
      }));
      for (const x of d.files) {
        const key = look(x.name, x.imageMediaMetadata || x.videoMediaMetadata);
        if (key) done.looks.add(key);
        if (x.md5Checksum) done.sums.add(x.md5Checksum);
        if (x.appProperties?.srcId) done.ids.add(x.appProperties.srcId);
      }
      page = d.nextPageToken || '';
    } while (page);
    return done;
  }

  async function copy(src, dst, f, done) {
    if (done?.ids.has(mark(f.id))) return 'skipped';
    const tmp = path.join(os.tmpdir(), crypto.randomBytes(8).toString('hex'));
    try {
      const r = await call(src, f.url);
      await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(tmp));
      const size = fs.statSync(tmp).size;
      let sum;
      if (done) {
        const h = crypto.createHash('md5');
        for await (const chunk of fs.createReadStream(tmp)) h.update(chunk);
        sum = h.digest('hex');
        if (done.sums.has(sum)) return 'skipped';
      }
      const file = () => ({ body: fs.createReadStream(tmp), duplex: 'half' });
      if (dst.kind === 'drive') {
        const start = await call(dst, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': f.type },
          body: JSON.stringify({ name: f.name, appProperties: { srcId: mark(f.id) }, createdTime: f.taken, modifiedTime: f.taken })
        });
        await call(dst, start.headers.get('location'), { method: 'PUT', headers: { 'Content-Length': String(size) }, ...file() });
      } else {
        const up = await call(dst, `${PHOTOS}/uploads`, {
          method: 'POST', ...file(),
          headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size), 'X-Goog-Upload-Content-Type': f.type, 'X-Goog-Upload-Protocol': 'raw' }
        });
        const d = await post(dst, `${PHOTOS}/mediaItems:batchCreate`, {
          newMediaItems: [{ simpleMediaItem: { uploadToken: await up.text(), fileName: f.name } }]
        });
        const status = d.newMediaItemResults[0].status;
        if (status.code) throw new Error(status.message);
      }
      if (done) { done.ids.add(mark(f.id)); done.sums.add(sum); }
      return 'done';
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  async function run(src, dst) {
    const base = E.RENDER_EXTERNAL_URL;
    const awake = setInterval(() => base && fetch(base + '/health').catch(() => {}), 5 * 60000);
    let fresh = Date.now(), done = null;
    try {
      if (dst.kind === 'drive') done = await existing(dst);
    } catch (e) {
      job.items.forEach(f => f.status = 'failed: ' + e.message);
      job.stop = true;
    }
    for (const f of job.items)
      if (done && (done.ids.has(mark(f.id)) || done.looks.has(f.key))) f.status = 'skipped';
    job.scanning = false;
    for (const f of job.items) {
      if (job.stop) break;
      if (f.status === 'skipped') continue;
      f.status = 'copying';
      try {
        if (src.kind === 'photos' && Date.now() - fresh > 45 * 60000) {
          const urls = new Map((await pickedFiles(src)).map(x => [x.id, x.url]));
          job.items.forEach(x => x.url = urls.get(x.id) || x.url);
          fresh = Date.now();
        }
        f.status = await copy(src, dst, f, done);
      } catch (e) {
        f.status = 'failed: ' + e.message;
      }
      persist();
    }
    clearInterval(awake);
    job.running = false;
    persist();
  }

  const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(400).json({ error: e.message }));
  const admin = need(true);
  const redirect = req => `${E.APP_URL || req.protocol + '://' + req.get('host')}/transfer/callback`;

  app.get('/transfer/connect', admin, (req, res) => {
    const { side, kind } = req.query, scope = SCOPES[`${side}-${kind}`];
    if (!scope) return res.sendStatus(400);
    const nonce = crypto.randomBytes(16).toString('hex');
    pending.set(nonce, { side, kind });
    res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: E.GOOGLE_CLIENT_ID, redirect_uri: redirect(req), response_type: 'code', state: nonce,
      access_type: 'offline', prompt: 'consent select_account',
      scope: 'openid email https://www.googleapis.com/auth/' + scope
    }));
  });
  app.get('/transfer/callback', wrap(async (req, res) => {
    const p = pending.get(req.query.state);
    pending.delete(req.query.state);
    if (p && req.query.code) {
      const d = await token({ grant_type: 'authorization_code', code: req.query.code, redirect_uri: redirect(req) });
      const s = { kind: p.kind, access: d.access_token, refresh: d.refresh_token, exp: Date.now() + (d.expires_in - 60) * 1000 };
      s.email = (await json(s, 'https://openidconnect.googleapis.com/v1/userinfo')).email;
      sides[p.side] = s;
      if (p.side === 'src') session = null;
      persist();
    }
    res.redirect('/transfer.html');
  }));
  app.get('/transfer/state', admin, (req, res) => res.json({
    src: sides.src && { kind: sides.src.kind, email: sides.src.email },
    dst: sides.dst && { kind: sides.dst.kind, email: sides.dst.email },
    job: job && { running: job.running, scanning: job.scanning, items: job.items.map(({ name, status }) => ({ name, status })) }
  }));
  app.get('/transfer/files', admin, wrap(async (req, res) => {
    if (sides.src?.kind !== 'drive') throw new Error('Sign in to a Drive source first');
    res.json((await driveFiles(sides.src)).map(({ id, name }) => ({ id, name })));
  }));
  app.post('/transfer/pick', admin, wrap(async (req, res) => {
    if (sides.src?.kind !== 'photos') throw new Error('Sign in to a Photos source first');
    const d = await post(sides.src, `${PICKER}/sessions`, {});
    session = d.id;
    persist();
    res.json({ url: d.pickerUri + '/autoclose' });
  }));
  app.post('/transfer/start', admin, wrap(async (req, res) => {
    await begin(req.body.ids, req.body.all);
    res.json({});
  }));
  app.post('/transfer/stop', admin, (req, res) => { if (job) job.stop = true; persist(); res.json({}); });
};
