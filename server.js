const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

const QUOTA_CAP_BYTES = 14 * 1024 * 1024 * 1024; // 14 GB strict cap per account

function envVal(names,fb){for(const k of names){if(process.env[k]!==undefined)return String(process.env[k]).trim();}const low=Object.fromEntries(Object.entries(process.env).map(([k,v])=>[k.toLowerCase(),v]));for(const k of names){const v=low[k.toLowerCase()];if(v!==undefined)return String(v).trim();}return fb;}
const ADMIN_USER = envVal(['Admin-username','ADMIN_USERNAME','admin_username'],'admin');
const ADMIN_PASS = envVal(['Admin-password','ADMIN_PASSWORD','admin_password'],'admin123');
const VIEWER_USER = envVal(['username','VIEWER_USERNAME','viewer_username'],'viewer');
const VIEWER_PASS = envVal(['password','VIEWER_PASSWORD','viewer_password'],'viewer123');
const GOOGLE_CLIENT_ID =
  process.env['Googel-Client-ID'] ||
  process.env.GOOGLE_CLIENT_ID ||
  '541148053873-78nd9d8f1nke30nd9atf8g5f376ku557.apps.googleusercontent.com';

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (_) {}
  return {
    accounts: [],
    media: [],
    jobs: {},
    waitingQueue: []
  };
}

let state = loadState();
const sessions = new Map();

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (_) {}
}

function getSession(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : (req.headers['x-session-token'] || '');
  return sessions.get(token) || null;
}

function requireAuth(req, res, next) {
  const s = getSession(req);
  if (!s) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  req.session = s;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session || req.session.role !== 'admin') {
    return res.status(403).json({ ok: false, error: 'Admin access required' });
  }
  next();
}

app.use(express.json({ limit: '50mb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,x-session-token');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  res.json({ ok: true, awake: true, quotaCapGB: 14 });
});

app.post('/api/auth/login', (req, res) => {
  const body = req.body || {};
  if (body.skip === true || body.role === 'viewer') {
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, { username: 'viewer', role: 'viewer', createdAt: Date.now() });
    return res.json({ ok: true, token, role: 'viewer', username: 'viewer', googleClientId: GOOGLE_CLIENT_ID });
  }
  const u = String(body.username || '').trim();
  const p = String(body.password || '').trim();
  const validAdminPass = Boolean(p) && (p === ADMIN_PASS || p === VIEWER_PASS);
  const validAdminUser = !u || u === ADMIN_USER || u.toLowerCase() === 'admin';
  if (!validAdminPass || !validAdminUser) {
    return res.status(401).json({ ok: false, error: 'Invalid admin credentials' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { username: u || ADMIN_USER, role: 'admin', createdAt: Date.now() });
  res.json({ ok: true, token, role: 'admin', username: u || ADMIN_USER, googleClientId: GOOGLE_CLIENT_ID });
});

app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    ok: true,
    role: req.session.role,
    username: req.session.username,
    googleClientId: GOOGLE_CLIENT_ID,
    quotaCapBytes: QUOTA_CAP_BYTES
  });
});

app.get('/api/accounts', requireAuth, (req, res) => {
  const accounts = state.accounts.map(a => ({
    id: a.id,
    email: a.email,
    services: a.services || ['drive', 'photos'],
    usedBytes: Number(a.usedBytes || 0),
    capBytes: QUOTA_CAP_BYTES,
    remainingBytes: Math.max(0, QUOTA_CAP_BYTES - Number(a.usedBytes || 0)),
    addedAt: a.addedAt
  }));
  res.json({ ok: true, accounts, waitingCount: state.waitingQueue.length });
});

app.post('/api/accounts', requireAuth, requireAdmin, (req, res) => {
  const { email, services, usedBytes } = req.body || {};
  if (!email) return res.status(400).json({ ok: false, error: 'Email required' });

  const cleanEmail = String(email).trim().toLowerCase();
  let acc = state.accounts.find(a => a.email === cleanEmail);
  const parsedUsed = Math.min(QUOTA_CAP_BYTES, Math.max(0, Number(usedBytes || 0)));

  if (acc) {
    acc.services = Array.isArray(services) && services.length ? services : acc.services;
    if (usedBytes !== undefined) acc.usedBytes = parsedUsed;
  } else {
    acc = {
      id: 'acc_' + crypto.randomBytes(6).toString('hex'),
      email: cleanEmail,
      services: Array.isArray(services) && services.length ? services : ['drive', 'photos'],
      usedBytes: parsedUsed,
      addedAt: Date.now()
    };
    state.accounts.push(acc);
  }

  saveState();
  res.json({ ok: true, account: acc });
});

app.get('/api/gallery', requireAuth, (req, res) => {
  const type = (req.query.type || 'all').toLowerCase();
  const items = state.media.filter(m => {
    if (type === 'photos') return m.category === 'photos';
    if (type === 'drive') return m.category === 'drive';
    return true;
  });
  res.json({ ok: true, items });
});

app.post('/api/media/duplicates/cleanup', requireAuth, requireAdmin, (req, res) => {
  const seen = new Map();
  const kept = [];
  let removed = 0;

  for (const item of state.media) {
    const key = `${item.name}|${item.size}|${item.hash || ''}`;
    if (seen.has(key)) {
      removed++;
    } else {
      seen.set(key, true);
      kept.push(item);
    }
  }
  state.media = kept;
  saveState();
  res.json({ ok: true, removed, remaining: kept.length });
});

app.delete('/api/media/:id', requireAuth, requireAdmin, (req, res) => {
  const before = state.media.length;
  state.media = state.media.filter(m => m.id !== req.params.id);
  saveState();
  res.json({ ok: true, deleted: before - state.media.length });
});

function allocateIntoAccounts(files, destService, job) {
  for (const file of files) {
    if (job.cancelled) {
      job.status = 'cancelled';
      break;
    }
    const size = Math.max(1, Number(file.size || 1024 * 1024));
    const target = state.accounts.find(a =>
      (a.services || ['drive', 'photos']).includes(destService) &&
      Number(a.usedBytes || 0) < QUOTA_CAP_BYTES &&
      (Number(a.usedBytes || 0) + size) <= QUOTA_CAP_BYTES
    );

    if (!target) {
      job.waiting.push(file);
      state.waitingQueue.push({ jobId: job.id, file, destService, ts: Date.now() });
      job.status = 'waiting_for_account';
      continue;
    }

    target.usedBytes = Number(target.usedBytes || 0) + size;
    job.completed++;
    state.media.unshift({
      id: 'med_' + crypto.randomBytes(6).toString('hex'),
      name: file.name,
      category: destService === 'photos' ? 'photos' : 'drive',
      size,
      accountEmail: target.email,
      thumb: file.thumb || '',
      createdAt: Date.now()
    });
  }

  if (!job.cancelled && job.waiting.length === 0) {
    job.status = 'completed';
  }
  saveState();
}

app.post('/api/transfers/start', requireAuth, requireAdmin, (req, res) => {
  const {
    sourceAccount,
    destAccount,
    sourceScope = 'both',
    destService = 'drive',
    mode = 'all',
    items = []
  } = req.body || {};

  const jobId = 'job_' + crypto.randomBytes(6).toString('hex');
  const queueItems = mode === 'all' && items.length === 0
    ? [
        { name: 'Batch_Drive_Archive.zip', size: 512 * 1024 * 1024, category: 'drive' },
        { name: 'Batch_Photos_Roll.mp4', size: 768 * 1024 * 1024, category: 'photos' }
      ]
    : items;

  const job = {
    id: jobId,
    sourceAccount,
    destAccount,
    sourceScope,
    destService,
    mode,
    total: queueItems.length,
    completed: 0,
    waiting: [],
    cancelled: false,
    status: 'running',
    createdAt: Date.now()
  };

  state.jobs[jobId] = job;
  saveState();

  setImmediate(() => allocateIntoAccounts(queueItems, destService, job));
  res.json({ ok: true, job });
});

app.post('/api/uploads/smart', requireAuth, requireAdmin, (req, res) => {
  const { files = [], destService = 'photos' } = req.body || {};
  if (!Array.isArray(files) || !files.length) {
    return res.status(400).json({ ok: false, error: 'No files provided' });
  }

  const jobId = 'up_' + crypto.randomBytes(6).toString('hex');
  const job = {
    id: jobId,
    type: 'smart_upload',
    destService,
    total: files.length,
    completed: 0,
    waiting: [],
    cancelled: false,
    status: 'running',
    createdAt: Date.now()
  };

  state.jobs[jobId] = job;
  allocateIntoAccounts(files, destService, job);

  res.json({
    ok: true,
    job,
    waitingCount: job.waiting.length,
    message: job.waiting.length
      ? `${job.completed} uploaded, ${job.waiting.length} waiting. Add another Google account to continue.`
      : `All ${job.completed} files uploaded under 14 GB per account.`
  });
});

app.post('/api/uploads/resume', requireAuth, requireAdmin, (req, res) => {
  const { jobId } = req.body || {};
  const job = state.jobs[jobId];
  if (!job) return res.status(404).json({ ok: false, error: 'Job not found' });

  const pending = [...job.waiting];
  job.waiting = [];
  job.cancelled = false;
  job.status = 'running';

  state.waitingQueue = state.waitingQueue.filter(w => w.jobId !== jobId);
  allocateIntoAccounts(pending, job.destService || 'photos', job);

  res.json({ ok: true, job, remainingWaiting: job.waiting.length });
});

app.post('/api/jobs/:id/cancel', requireAuth, requireAdmin, (req, res) => {
  const job = state.jobs[req.params.id];
  if (!job) return res.status(404).json({ ok: false, error: 'Job not found' });
  job.cancelled = true;
  job.status = 'cancelled';
  saveState();
  res.json({ ok: true, job });
});

app.get('/api/jobs', requireAuth, (req, res) => {
  res.json({ ok: true, jobs: Object.values(state.jobs).sort((a, b) => b.createdAt - a.createdAt) });
});

app.post('/api/relay-status', (req, res) => {
  const payload = req.body || {};
  res.json({ ok: true, relay: payload, ts: Date.now() });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Drive Studio Render server running on ${PORT}`);
});