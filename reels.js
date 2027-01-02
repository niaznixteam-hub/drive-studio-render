const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const E = process.env;
const API = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'Drive Studio Reels';
const MUSIC = 'https://raw.githubusercontent.com/tannerhelland/free-music/HEAD/mp3/';
const SONGS = { happy: ['Daybreak', 'Wild Waters', 'Crossroads'], calm: ['A Memory Away', 'Familiar Roads', 'Home', 'Remember'], funny: ['Clowns'], newyear: ['Carol of the Bells (Christmas)'] };
const week = () => String(Math.floor(Date.now() / (7 * 864e5)));
const pick = (a, n) => [...a].map(x => [Math.random(), x]).sort((p, q) => p[0] - q[0]).slice(0, n).map(p => p[1]);

module.exports = (app, need, core) => {
  let busy = false, status = '';
  const ffmpeg = () => E.FFMPEG_PATH || require('ffmpeg-static');
  const run = args => new Promise((ok, no) => execFile(ffmpeg(), ['-y', '-loglevel', 'error', '-threads', '1', ...args],
    { timeout: 10 * 60000, maxBuffer: 1e7 }, (e, o, err) => e ? no(new Error(err.slice(-200) || e.message)) : ok()));
  const master = () => core.state().master;
  const bearer = async () => ({ Authorization: 'Bearer ' + await core.access(master()) });

  const reels = () => core.list(master(), "trashed=false and appProperties has { key='reel' and value='1' }", 'id,name,createdTime,appProperties');
  const patch = (id, body) => core.drive(master(), `/files/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  async function save(file, name) {
    let folder = (await core.list(master(), `trashed=false and name='${FOLDER}' and mimeType='application/vnd.google-apps.folder'`, 'id'))[0];
    const post = body => core.drive(master(), '/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!folder) folder = await post({ name: FOLDER, mimeType: 'application/vnd.google-apps.folder' });
    const f = await post({ name, mimeType: 'video/mp4', parents: [folder.id], appProperties: { reel: '1', saved: '0', week: week() } });
    await core.drive(master(), `https://www.googleapis.com/upload/drive/v3/files/${f.id}?uploadType=media`, {
      method: 'PATCH', headers: { 'Content-Type': 'video/mp4' }, body: fs.readFileSync(file)
    });
  }

  async function download(url, headers, file) {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(5 * 60000) });
    if (!r.ok) throw new Error('Download failed ' + r.status);
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(file));
  }
  async function thumb(m, size) {
    const h = { Authorization: 'Bearer ' + await core.access(m.email) };
    const { thumbnailLink } = await core.drive(m.email, `/files/${m.id}?fields=thumbnailLink`);
    if (!thumbnailLink) throw new Error('No thumbnail');
    const r = await fetch(thumbnailLink.replace(/=s\d+$/, '=s' + size), { headers: h });
    if (!r.ok) throw new Error('Thumbnail failed');
    return Buffer.from(await r.arrayBuffer());
  }

  async function gemini(parts) {
    if (!E.GEMINI_API_KEY) throw new Error('Set GEMINI_API_KEY in Render');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${E.GEMINI_MODEL || 'gemini-3.5-flash-lite'}:generateContent`;
    for (let i = 0; i < 3; i++) {
      const r = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': E.GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: 'application/json' } }),
        signal: AbortSignal.timeout(3 * 60000)
      });
      if (r.status === 429 || r.status === 503) { await new Promise(ok => setTimeout(ok, 65000)); continue; }
      const d = await r.json();
      if (!r.ok) throw new Error('Gemini: ' + d.error?.message);
      return JSON.parse(d.candidates[0].content.parts[0].text);
    }
    throw new Error('Gemini is busy or the free limit is used up');
  }
  const inline = (type, buf) => ({ inline_data: { mime_type: type, data: buf.toString('base64') } });

  async function choose(pool, newYear) {
    const found = [];
    for (const m of pick(pool, 16)) {
      try { found.push({ m, img: await thumb(m, 320) }); } catch {}
    }
    if (found.length < 3) throw new Error('Not enough photos or videos');
    let answer = {};
    try {
      const parts = [{ text: `These are numbered photos and video frames from a group of friends. Choose the 8 that make the best ${newYear ? 'New Year ' : ''}memory video: happy faces, friends together, moments that repeat. Skip screenshots, documents and blurry ones. Reply as JSON {"order":[numbers],"title":"short title","mood":"happy" or "calm" or "funny"}` }];
      found.forEach((f, i) => parts.push({ text: 'Number ' + i }, inline('image/jpeg', f.img)));
      answer = await gemini(parts);
    } catch (e) { core.log('AI pick skipped: ' + e.message); }
    const chosen = [...new Set(answer.order || [])].map(i => found[i]?.m).filter(Boolean).slice(0, 8);
    return {
      items: chosen.length >= 3 ? chosen : found.slice(0, 8).map(f => f.m),
      title: String(answer.title || 'Memories').replace(/[^\p{L}\p{N} ]/gu, '').slice(0, 40),
      mood: newYear ? 'newyear' : SONGS[answer.mood] ? answer.mood : 'happy'
    };
  }

  async function clip(m, dir, n, seconds) {
    const out = path.join(dir, `c${n}.mp4`), src = path.join(dir, `s${n}`);
    const end = ['-t', String(seconds), '-an', '-vf', 'scale=480:854:force_original_aspect_ratio=decrease,pad=480:854:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p',
      '-r', '24', '-c:v', 'libx264', '-preset', 'ultrafast', out];
    const video = m.mimeType.startsWith('video/') && Number(m.size) < 60e6;
    if (video) {
      await download(`${API}/files/${m.id}?alt=media`, { Authorization: 'Bearer ' + await core.access(m.email) }, src);
      let start = 0;
      if (Number(m.size) < 14e6) {
        try {
          const a = await gemini([{ text: `Find the best ${Math.ceil(seconds)} second moment in this video. Reply as JSON {"start":seconds}` }, inline(m.mimeType, fs.readFileSync(src))]);
          start = Math.max(0, Number(a.start) || 0);
        } catch (e) { core.log('AI clip time skipped: ' + e.message); }
      }
      await run(['-ss', String(start), '-i', src, ...end]);
      if (fs.statSync(out).size < 2000) await run(['-i', src, ...end]);
    } else {
      fs.writeFileSync(src, await thumb(m, 1280));
      await run(['-loop', '1', '-i', src, ...end]);
    }
    fs.rmSync(src, { force: true });
    return out;
  }

  async function one(pool, newYear) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-'));
    try {
      const { items, title, mood } = await choose(pool, newYear);
      const clips = [];
      for (const [n, m] of items.entries()) {
        try { clips.push(await clip(m, dir, n, 30 / items.length)); } catch (e) { core.log('Clip skipped: ' + e.message); }
      }
      if (!clips.length) throw new Error('No clips could be made');
      const txt = path.join(dir, 'list.txt'), song = path.join(dir, 'song.mp3'), out = path.join(dir, 'reel.mp4');
      fs.writeFileSync(txt, clips.map(c => `file '${c}'`).join('\n'));
      await download(MUSIC + encodeURIComponent(pick(SONGS[mood], 1)[0] + '.mp3'), {}, song);
      await run(['-f', 'concat', '-safe', '0', '-i', txt, '-stream_loop', '-1', '-i', song, '-map', '0:v', '-map', '1:a',
        '-c:v', 'copy', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', out]);
      await save(out, `${newYear ? 'New Year - ' : ''}${title || 'Memories'}.mp4`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async function make() {
    if (busy) return;
    if (!master()) throw new Error('Connect the master account first');
    busy = true;
    const awake = setInterval(() => E.RENDER_EXTERNAL_URL && fetch(E.RENDER_EXTERNAL_URL + '/health').catch(() => {}), 5 * 60000);
    try {
      const all = core.state().media;
      if (all.length < 3) throw new Error('No media yet. Add a gallery account and tap Sync all');
      const have = (await reels()).filter(r => r.appProperties.week === week());
      let failures = 0;
      for (let n = have.length; n < 7 && failures < 3;) {
        status = `Making video ${n + 1} of 7`;
        const newYear = new Date().getMonth() === 0 && new Date().getDate() <= 14 && !have.some(r => r.name.startsWith('New Year')) && n === have.length;
        const holiday = all.filter(m => /-(12-(2[5-9]|3\d)|01-0[12])T/.test(m.createdTime));
        const month = pick(all, 1)[0].createdTime.slice(0, 7);
        const same = all.filter(m => m.createdTime.startsWith(month));
        try {
          await one(newYear && holiday.length >= 3 ? holiday : same.length >= 16 ? same : all, newYear);
          n++;
          for (const r of await reels())
            if (r.appProperties.week !== week() && r.appProperties.saved !== '1') await patch(r.id, { trashed: true });
        } catch (e) { failures++; status = e.message; core.log('Reel failed: ' + e.message); }
      }
      status = failures >= 3 ? 'Stopped: ' + status : 'This week is ready';
    } finally {
      clearInterval(awake);
      busy = false;
    }
  }
  const start = () => make().catch(e => { status = e.message; core.log(e.message); });

  const wrap = fn => (req, res) => fn(req, res).catch(e => { if (!res.headersSent) res.status(400).json({ error: e.message }); });

  app.get('/reels/list', need(), wrap(async (req, res) => {
    const all = master() ? await reels() : [];
    res.json({ status, busy, reels: all.map(r => ({ id: r.id, name: r.name.replace(/\.mp4$/, ''), createdTime: r.createdTime, saved: r.appProperties.saved === '1' })) });
  }));
  app.post('/reels/make', need(true), (req, res) => { start(); res.json({}); });
  app.post('/reels/save', need(), wrap(async (req, res) => {
    if (!(await reels()).some(r => r.id === req.body.id)) throw new Error('Video not found');
    await patch(req.body.id, { appProperties: { saved: '1' } });
    res.json({});
  }));
  app.get('/reels/cron', (req, res) => {
    if (!E.CRON_KEY || req.query.key !== E.CRON_KEY) return res.sendStatus(403);
    start();
    res.send('ok');
  });
  app.get('/reels/video/:id', need(), wrap(async (req, res) => {
    if (!(await reels()).some(r => r.id === req.params.id)) return res.sendStatus(404);
    const headers = await bearer();
    if (req.headers.range) headers.Range = req.headers.range;
    const r = await fetch(`${API}/files/${req.params.id}?alt=media`, { headers });
    res.status(r.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges'])
      if (r.headers.get(h)) res.set(h, r.headers.get(h));
    const body = Readable.fromWeb(r.body);
    body.on('error', () => res.destroy());
    res.on('close', () => body.destroy());
    body.pipe(res);
  }));

  app.get('/reels/master-key', need(true), (req, res) => {
    const m = master();
    if (!m) return res.send('Connect the master account first.');
    res.type('text').send(`${m}|${core.state().accounts[m].refresh}`);
  });

  (async () => {
    const [email, refresh] = (E.MASTER_KEY || '').split('|');
    if (!refresh) return;
    const s = core.state();
    s.master = email;
    s.accounts[email] = { refresh };
    await core.restore();
    for (const e of Object.keys(s.accounts)) await core.sync(e).catch(x => core.log(x.message));
    await make();
  })().catch(e => { status = e.message; core.log('Startup: ' + e.message); });
};
