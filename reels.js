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
    const f = await post({ name, mimeType: 'video/mp4', parents: [folder.id], appProperties: { reel: '1', saved: '0', week: week(), v: '3' } });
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

  const CACHE = 'drive-studio-funny-moments.json';
  const hasAudio = file => new Promise(ok => execFile(ffmpeg(), ['-i', file], (e, o, err) => ok(/Audio:/.test(err))));

  async function loadCache() {
    const f = (await core.list(master(), `name='${CACHE}' and trashed=false`, 'id'))[0];
    if (!f) return { id: null, videos: {}, running: false };
    const d = await core.drive(master(), `/files/${f.id}?alt=media`);
    return { videos: d.videos || {}, running: !!d.running, id: f.id };
  }
  async function saveCache(cache) {
    if (!cache.id) cache.id = (await core.drive(master(), '/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: CACHE }) })).id;
    await core.drive(master(), `https://www.googleapis.com/upload/drive/v3/files/${cache.id}?uploadType=media`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ videos: cache.videos, running: cache.running })
    });
  }
  const source = async (m, file) => download(`${API}/files/${m.id}?alt=media`, { Authorization: 'Bearer ' + await core.access(m.email) }, file);

  // Large videos go through Google's file upload, then are deleted there
  async function upload(file, type) {
    const key = { 'x-goog-api-key': E.GEMINI_API_KEY };
    const base = 'https://generativelanguage.googleapis.com';
    const size = String(fs.statSync(file).size);
    const start = await fetch(base + '/upload/v1beta/files', {
      method: 'POST', body: JSON.stringify({ file: { display_name: 'scan' } }),
      headers: { ...key, 'Content-Type': 'application/json', 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': size, 'X-Goog-Upload-Header-Content-Type': type }
    });
    if (!start.ok) throw new Error('Gemini upload refused ' + start.status);
    const r = await fetch(start.headers.get('x-goog-upload-url'), {
      method: 'POST', body: fs.createReadStream(file), duplex: 'half', signal: AbortSignal.timeout(10 * 60000),
      headers: { 'Content-Length': size, 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }
    });
    if (!r.ok) throw new Error('Gemini upload failed ' + r.status);
    let f = (await r.json()).file;
    for (let i = 0; f.state === 'PROCESSING' && i < 60; i++) {
      await new Promise(ok => setTimeout(ok, 5000));
      f = await (await fetch(`${base}/v1beta/${f.name}`, { headers: key })).json();
    }
    if (f.state !== 'ACTIVE') throw new Error('Gemini could not read this video');
    return { part: { file_data: { mime_type: type, file_uri: f.uri } }, remove: () => fetch(`${base}/v1beta/${f.name}`, { method: 'DELETE', headers: key }).catch(() => {}) };
  }

  async function scan(videos, cache) {
    const todo = videos.filter(m => !cache.videos[m.id]);
    let n = 0, limited = false;
    for (const m of todo) {
      status = `Watching video ${++n} of ${todo.length}`;
      const file = path.join(os.tmpdir(), 'scan-' + m.id);
      let big;
      try {
        await source(m, file);
        const video = Number(m.size) < 14e6 ? inline(m.mimeType, fs.readFileSync(file)) : (big = await upload(file, m.mimeType)).part;
        const a = await gemini([{ text: 'Watch and listen to this video of a group of friends. Find only the really funny moments: laughter, jokes, teasing, surprises, and habits or running jokes such as someone pulling out a camera while others talk. Each moment is 3 to 8 seconds and starts and ends between sentences. If nothing is funny, return an empty list. Reply as JSON {"moments":[{"start":seconds,"end":seconds,"what":"who does or says what, with clothing or looks","score":1-10}]}' }, video]);
        cache.videos[m.id] = (a.moments || []).slice(0, 5);
        await saveCache(cache);
      } catch (e) {
        core.log('Video skipped: ' + e.message);
        if (/free limit|GEMINI_API_KEY/.test(e.message)) { limited = true; break; }
        // Remember unreadable videos so they are not tried again
        if (/could not read/.test(e.message)) { cache.videos[m.id] = []; await saveCache(cache); }
      } finally {
        if (big) await big.remove();
        fs.rmSync(file, { force: true });
      }
    }
    return limited;
  }

  async function plan(moments, newYear) {
    let answer = {};
    try {
      const lines = moments.map((x, i) => `${i}: ${x.what} (score ${x.score}, ${x.m.createdTime.slice(0, 10)})`).join('\n');
      answer = await gemini([{ text: `Moments from friends' videos:\n${lines}\nMake one ${newYear ? 'New Year ' : ''}compilation of 5 to 7 moments, about 32 seconds in total. Prefer one action or joke that repeats across different videos; otherwise the funniest. Reply as JSON {"order":[numbers],"title":"short funny title"}` }]);
    } catch (e) { core.log('AI plan skipped: ' + e.message); }
    let chosen = [...new Set(answer.order || [])].map(i => moments[i]).filter(Boolean).slice(0, 7);
    if (chosen.length < 3) chosen = [...moments].sort((a, b) => b.score - a.score).slice(0, 6);
    return {
      items: chosen,
      title: String(answer.title || 'Best moments').replace(/[^\p{L}\p{N} ]/gu, '').slice(0, 40)
    };
  }

  async function clip(x, dir, n, max) {
    const out = path.join(dir, `c${n}.mp4`), src = path.join(dir, `s${n}`);
    await source(x.m, src);
    const start = Math.max(0, Number(x.start) || 0);
    const length = Math.min(max, Math.max(3, Number(x.end) - start || max));
    const silent = await hasAudio(src) ? [] : ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo'];
    await run(['-ss', String(start), '-i', src, ...silent, '-map', '0:v:0', '-map', silent.length ? '1:a' : '0:a:0', '-t', String(length),
      '-vf', 'scale=480:854:force_original_aspect_ratio=decrease,pad=480:854:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p',
      '-af', 'apad', '-r', '24', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-ar', '44100', '-ac', '2', out]);
    fs.rmSync(src, { force: true });
    return out;
  }

  async function one(moments, newYear, used) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-'));
    try {
      const { items, title } = await plan(moments, newYear);
      items.forEach(x => used.add(x.key));
      const clips = [];
      for (const [n, x] of items.entries()) {
        try { clips.push(await clip(x, dir, n, Math.min(8, 34 / items.length))); } catch (e) { core.log('Clip skipped: ' + e.message); }
      }
      if (!clips.length) throw new Error('No clips could be made');
      const txt = path.join(dir, 'list.txt'), out = path.join(dir, 'reel.mp4');
      fs.writeFileSync(txt, clips.map(c => `file '${c}'`).join('\n'));
      await run(['-f', 'concat', '-safe', '0', '-i', txt, '-c', 'copy', '-movflags', '+faststart', out]);
      await save(out, `${newYear ? 'New Year - ' : ''}${title || 'Best moments'}.mp4`);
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
      const videos = core.state().media.filter(m => m.mimeType.startsWith('video/') && Number(m.size) < 200e6);
      if (!videos.length) throw new Error('No videos found. Add a gallery account and tap Sync all');
      const cache = await loadCache();
      cache.running = true;
      await saveCache(cache);
      const limited = await scan(videos, cache);
      const moments = videos.flatMap(m => (cache.videos[m.id] || []).map((x, i) => ({ ...x, m, key: m.id + ':' + i })));
      const have = (await reels()).filter(r => r.appProperties.week === week() && r.appProperties.v === '3');
      const used = new Set();
      let failures = 0, made = have.length;
      while (made < 7 && failures < 3) {
        const free = moments.filter(x => !used.has(x.key));
        if (free.length < 3) break;
        status = `Making video ${made + 1} of 7`;
        const newYear = new Date().getMonth() === 0 && new Date().getDate() <= 14 && !have.some(r => r.name.startsWith('New Year')) && made === have.length;
        const holiday = free.filter(x => /-(12-(2[5-9]|3\d)|01-0[12])T/.test(x.m.createdTime));
        try {
          await one(pick(newYear && holiday.length >= 3 ? holiday : free, 60), newYear, used);
          made++;
          for (const r of await reels())
            if ((r.appProperties.week !== week() || r.appProperties.v !== '3') && r.appProperties.saved !== '1') await patch(r.id, { trashed: true });
        } catch (e) { failures++; status = e.message; core.log('Reel failed: ' + e.message); }
      }
      status = failures >= 3 ? 'Stopped: ' + status : made >= 7 ? 'This week is ready' : `${made} videos made.`;
      if (limited) status += ' Free AI limit reached; it tries again in 3 hours.';
      cache.running = limited;
      await saveCache(cache);
    } finally {
      clearInterval(awake);
      busy = false;
    }
  }
  const start = () => make().catch(e => { status = e.message; core.log(e.message); });

  // Continue unfinished watching after a redeploy, or after the free limit
  let checked = null, last = 0;
  async function resume() {
    const m = master();
    if (!m || busy || (m === checked && Date.now() - last < 3 * 36e5)) return;
    try {
      const cache = await loadCache();
      checked = m;
      last = Date.now();
      if (cache.running) start();
    } catch (e) { core.log('Video resume: ' + e.message); }
  }
  setInterval(resume, 30000).unref();

  const wrap = fn => (req, res) => fn(req, res).catch(e => { if (!res.headersSent) res.status(400).json({ error: e.message }); });

  app.get('/reels/list', need(), wrap(async (req, res) => {
    const all = master() ? await reels() : [];
    res.json({ status, busy, reels: all.filter(r => r.appProperties.v === '3' || r.appProperties.saved === '1').map(r => ({ id: r.id, name: r.name.replace(/\.mp4$/, ''), createdTime: r.createdTime, saved: r.appProperties.saved === '1', likes: Number(r.appProperties.likes || 0) })) });
  }));
  app.post('/reels/make', need(true), wrap(async (req, res) => {
    if (req.body.fresh && !busy)
      for (const r of await reels()) if (r.appProperties.saved !== '1') await patch(r.id, { trashed: true });
    start();
    res.json({});
  }));
  let likes = Promise.resolve();
  app.post('/reels/like', need(), wrap(async (req, res) => {
    const step = likes.then(async () => {
      const r = (await reels()).find(x => x.id === req.body.id);
      if (!r) throw new Error('Video not found');
      const n = Math.max(0, Number(r.appProperties.likes || 0) + (req.body.on ? 1 : -1));
      await patch(r.id, { appProperties: { likes: String(n) } });
      return n;
    });
    likes = step.catch(() => {});
    res.json({ likes: await step });
  }));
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
    if (req.query.dl) res.attachment('drive-studio-reel.mp4');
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
