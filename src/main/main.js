// Electron main process: window, IPC, and long-running jobs (scan, put together,
// preview, revise, render, archive). All file work happens here; the UI only asks.
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const settings = require('../core/settings');
const project = require('../core/project');
const media = require('../core/media');
const edit = require('../core/edit');
const grade = require('../core/grade');
const claude = require('../core/claude');
const archive = require('../core/archive');
const transcript = require('../core/transcript');
const musicfeat = require('../core/musicfeat');
const multicam = require('../core/multicam');
const inserts = require('../core/inserts');
const colormatch = require('../core/colormatch');
const { Library } = require('../core/library');
const { Builder, PROFILES, gradeStill, endCardLength } = require('../core/build');

let win;
let lib = null; // footage index, shared by all projects
const jobs = new Map(); // id -> { cancelled, cancel }

function createWindow() {
  // Background jobs run without a window, so nobody mistakes one for the real app
  // (it has no recent projects of its own and quits when the job ends).
  const background = ['IAPYX_ADD_BROLL', 'IAPYX_RESTORE', 'IAPYX_RENDER', 'IAPYX_MATCH', 'IAPYX_REVISE', 'IAPYX_PREVIEW'].some(k => process.env[k]);
  win = new BrowserWindow({
    show: !background, skipTaskbar: background,
    width: 1600, height: 1000, minWidth: 1100, minHeight: 700,
    backgroundColor: '#0a0c0e', title: 'Iapyx Create',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
}

if (process.env.IAPYX_USERDATA) app.setPath('userData', process.env.IAPYX_USERDATA);

app.whenReady().then(() => {
  settings.init(app.getPath('userData'));
  lib = new Library(settings.dir);
  createWindow();
  // Headless jobs for running from a terminal on his PC (Remote Control), then quit:
  //   IAPYX_TOUR=out.mp4 IAPYX_PROJECT=dir   the app records itself going through its pages
  //   IAPYX_ADD_BROLL='{json}' IAPYX_PROJECT=dir   adds his own clip as b-roll, rebuilds the preview
  //   IAPYX_REVISE=dir   revise from every open note (Final review), rebuilds the preview
  if (process.env.IAPYX_TOUR) win.webContents.once('did-finish-load', () => tour(process.env.IAPYX_PROJECT, process.env.IAPYX_TOUR).catch(e => console.error(e)).finally(() => app.quit()));
  const headless = async (name, fn) => {
    const state = { cancelled: false };
    const progress = x => console.log(`[${name}] ${Math.round((x.pct || 0) * 100)}% ${x.stage || ''}`);
    try { const r = await fn(progress, state); console.log(`[${name}] done: ${r && r.summary ? r.summary : 'ok'}`); }
    catch (e) { console.error(`[${name}] failed: ${e.message}`); process.exitCode = 1; }
    app.quit();
  };
  if (process.env.IAPYX_ADD_BROLL) headless('add', async (progress, state) => { await addOwnBroll(process.env.IAPYX_PROJECT, JSON.parse(process.env.IAPYX_ADD_BROLL)); return preview(process.env.IAPYX_PROJECT, load(process.env.IAPYX_PROJECT), progress, state); });
  if (process.env.IAPYX_RESTORE) headless('restore', async (progress, state) => {
    const dir = process.env.IAPYX_PROJECT, o = JSON.parse(process.env.IAPYX_RESTORE);
    const p = await locked(dir, () => { const p = load(dir); edit.snapshot(p, 'Before putting a cut line back'); edit.restoreRange(p, o.clip, +o.from, +o.to); p.revision++; return save(dir, p); });
    return preview(dir, p, progress, state);
  });
  if (process.env.IAPYX_RENDER) headless('render', async (progress, state) => {
    const dir = process.env.IAPYX_PROJECT, p = load(dir);
    if (PROFILES[process.env.IAPYX_RENDER]) p.render.profile = process.env.IAPYX_RENDER;
    const b = new Builder(dir, p, { onProgress: progress });
    const name = `${(p.workingTitle || p.name).replace(/[<>:"/\\|?*]+/g, '-').trim()} - ${p.render.profile.split(' (')[0]}.mp4`;
    const r = await b.build('final', path.join(dir, 'exports', name));
    return { summary: `${r.file} (${r.duration.toFixed(1)} s)` };
  });
  if (process.env.IAPYX_MATCH) headless('match', (progress, state) => matchRun(process.env.IAPYX_MATCH, progress, state));
  //   IAPYX_PREVIEW=dir   rebuilds the preview only
  if (process.env.IAPYX_PREVIEW) headless('preview', (progress, state) => preview(process.env.IAPYX_PREVIEW, load(process.env.IAPYX_PREVIEW), progress, state));
  if (process.env.IAPYX_REVISE) headless('revise', (progress, state) => reviseRun(process.env.IAPYX_REVISE, null, progress, state));
  // Dev/test hook: IAPYX_SCREENSHOT=out.png [IAPYX_PROJECT=dir IAPYX_STAGE=review] captures the window and quits.
  if (process.env.IAPYX_SCREENSHOT) {
    win.webContents.on('console-message', (_e, _level, msg) => console.log('[renderer]', msg));
    win.webContents.once('did-finish-load', async () => {
      await new Promise(r => setTimeout(r, 1000));
      if (process.env.IAPYX_PROJECT) {
        await win.webContents.executeJavaScript(`openProject(${JSON.stringify(process.env.IAPYX_PROJECT)}).then(() => go(${JSON.stringify(process.env.IAPYX_STAGE || 'title')}))`);
      } else if (process.env.IAPYX_STAGE) await win.webContents.executeJavaScript(`go(${JSON.stringify(process.env.IAPYX_STAGE)})`);
      if (process.env.IAPYX_EVAL) await win.webContents.executeJavaScript(process.env.IAPYX_EVAL);
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.IAPYX_SCREENSHOT, img.toPNG());
        app.quit();
      }, +(process.env.IAPYX_WAIT || 2500));
    });
  }
});
app.on('window-all-closed', () => app.quit());

// A screen recording of the app itself: open the project, step through the pages, end on
// Final review with the preview playing. Frames are grabbed from the window (no screen
// capture needed) and made into a 30 fps video.
async function tour(dir, out) {
  const js = s => win.webContents.executeJavaScript(s);
  await new Promise(r => setTimeout(r, 1200));
  if (dir) await js(`openProject(${JSON.stringify(dir)})`);
  const frames = path.join(path.dirname(out), 'tour-frames');
  fs.rmSync(frames, { recursive: true, force: true });
  fs.mkdirSync(frames, { recursive: true });
  const FPS = 10;
  let n = 0, busy = false;
  const grab = setInterval(async () => {
    if (busy) return; busy = true;
    try { const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(frames, String(n++).padStart(5, '0') + '.jpg'), img.toJPEG(88)); } catch { /* skip */ }
    busy = false;
  }, 1000 / FPS);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const pages = (process.env.IAPYX_TOUR_PAGES || 'title,script,footage,library,color,l1,l2,l3,l4').split(',');
  const each = +(process.env.IAPYX_TOUR_EACH || 2000);
  for (const pg of pages) {
    await js(`go(${JSON.stringify(pg)})`);
    await wait(each * 0.45);
    await js(`(() => { const m = document.querySelector('#main'); if (m) m.scrollTo({ top: Math.min(m.scrollHeight, 360), behavior: 'smooth' }); })()`);
    await wait(each * 0.55);
  }
  await js(`go('review')`);
  await wait(600);
  const at = +(process.env.IAPYX_TOUR_AT || 0);
  await js(`(() => { const v = document.querySelector('#r-video'); if (v) { v.muted = true; v.currentTime = ${at}; v.play(); } })()`);
  await wait(+(process.env.IAPYX_TOUR_END || 8000));
  clearInterval(grab);
  await wait(300);
  await media.ffmpeg(['-y', '-framerate', String(FPS), '-i', path.join(frames, '%05d.jpg'), '-vf', 'fps=30,scale=1920:-2,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', out]);
  fs.rmSync(frames, { recursive: true, force: true });
  console.log('[tour] saved ' + out);
}

const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };
const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => fn(...args));

// Background job; progress goes to the 'job' channel.
// Once a job has ended (or been cancelled) it sends nothing more, so the bar at the
// top never keeps a finished job around.
const JOB_NAMES = { scan: 'Reading footage', assemble: 'Putting it together', preview: 'Building the preview', revise: 'Revising from notes',
  broll: 'Finding b-roll', score: 'Matching music', listen: 'Listening to your music', render: 'Rendering', archive: 'Archiving',
  describe: 'Describing footage', libscan: 'Looking for footage', transcribe: 'Transcribing', notes: 'Script notes', fillers: 'Removing ums and uhs', touches: 'Adding touches' };
function job(kind, fn) {
  const id = kind + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const state = { cancelled: false, cancel: null, ended: false };
  const name = JOB_NAMES[kind] || kind;
  const end = msg => { if (state.ended) return; state.ended = true; jobs.delete(id); send('job', { id, kind, name, done: true, ...msg }); };
  state.end = end;
  jobs.set(id, state);
  const progress = p => { if (!state.ended) send('job', { ...p, id, kind, name }); };
  progress({ stage: name + '…', pct: 0 });
  Promise.resolve()
    .then(() => fn(progress, state))
    .then(result => end(state.cancelled ? { error: 'Cancelled' } : { result }))
    .catch(e => end({ error: state.cancelled ? 'Cancelled' : (e.message || String(e)) }));
  return id;
}
handle('job:cancel', id => {
  const j = jobs.get(id);
  if (!j) return send('job', { id, done: true, error: 'Cancelled' });
  j.cancelled = true;
  try { if (j.cancel) j.cancel(); } catch { /* already stopped */ }
  // take it off the screen right away; the work stops at its next safe point
  j.end({ error: 'Cancelled' });
});

// One job at a time per project for anything that rewrites project.json, so two
// buttons pressed quickly can't overwrite each other's changes.
const locks = new Map();
function locked(dir, fn) {
  const prev = locks.get(dir) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(dir, next);
  return next;
}
const load = dir => project.open(dir).project;
const save = (dir, p) => project.save(dir, p);

// ---- settings ----
handle('settings:get', () => { const s = settings.get(); return { ...s, claude: { ...s.claude, ready: claudeFound(s.claude) }, elevenlabs: { apiKey: '', hasKey: !!(s.elevenlabs && s.elevenlabs.apiKey) }, userData: settings.dir }; });
handle('settings:set', patch => { settings.set(patch); return true; });
// Claude Code is "found" when its program exists (checked without running it, so no usage is spent)
function claudeFound(c) {
  const { cmd, pre } = claude.findClaude(c);
  if (pre.length) return fs.existsSync(pre[0]);
  return cmd === 'claude' ? process.platform !== 'win32' : fs.existsSync(cmd);
}
handle('claude:models', () => claude.MODELS);
handle('claude:test', () => claude.test(settings.get().claude));

// ---- dialogs / shell ----
handle('dialog:folder', async (title, defaultPath) => {
  const r = await dialog.showOpenDialog(win, { title, defaultPath, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('dialog:files', async (title, kinds) => {
  const ext = { image: ['jpg', 'jpeg', 'png', 'webp', 'bmp'], audio: ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'aif', 'aiff'], video: ['mp4', 'mov', 'mkv', 'm4v', 'mts'], lut: ['cube'] };
  const r = await dialog.showOpenDialog(win, { title, properties: ['openFile', 'multiSelections'], filters: [{ name: kinds.join(', '), extensions: kinds.flatMap(k => ext[k] || []) }] });
  return r.canceled ? [] : r.filePaths;
});
handle('shell:open', p => shell.openPath(p));
handle('shell:show', p => shell.showItemInFolder(p));
handle('shell:external', u => /^https?:\/\//.test(u) && shell.openExternal(u));
handle('file:read', f => fs.readFileSync(f));
handle('file:exists', f => !!f && fs.existsSync(f));

// ---- projects ----
const recentsFile = () => path.join(settings.dir, 'recent.json');
handle('project:recents', () => project.recents(recentsFile()));
handle('project:create', (dir, name) => { const r = project.create(dir, name); project.recents(recentsFile(), dir); return r; });
handle('project:open', dir => { const r = project.open(dir); project.recents(recentsFile(), dir); return r; });
// The UI sends only the top-level fields it changed, so it never overwrites work a
// background job (put together, revise) saved in the meantime.
const UI_FIELDS = new Set(['workingTitle', 'thumbnail', 'thumbEdit', 'cut', 'grade', 'musicMix', 'render', 'fundraiser', 'music', 'notes', 'clips', 'broll', 'musicPlan', 'gradeSide', 'inserts', 'sideMatch']);
handle('project:patch', (dir, patch) => locked(dir, () => {
  const p = load(dir);
  for (const [k, v] of Object.entries(patch || {})) if (UI_FIELDS.has(k)) p[k] = v;
  return save(dir, p);
}));
handle('project:saveText', (dir, name, text) => project.saveText(dir, name, text));
handle('project:assets', (dir, sub) => {
  const d = path.join(dir, 'assets', sub);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter(f => !f.startsWith('.')).map(f => ({ path: path.join(d, f), name: f, mtime: fs.statSync(path.join(d, f)).mtimeMs }))
    .filter(x => /\.(jpe?g|png|webp|bmp)$/i.test(x.name)).sort((a, b) => b.mtime - a.mtime);
});
handle('project:importAssets', (dir, sub, files) => {
  const d = path.join(dir, 'assets', sub); fs.mkdirSync(d, { recursive: true });
  return files.map(f => { const dest = require('../core/util').uniq(path.join(d, path.basename(f))); fs.copyFileSync(f, dest); return dest; });
});
handle('thumb:save', (dir, bytes, name) => {
  const d = path.join(dir, 'exports'); fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, path.basename(name)); fs.writeFileSync(f, Buffer.from(bytes)); return f;
});

// ---- footage + music ----
handle('footage:set', (dir, folder) => job('scan', progress => locked(dir, async () => {
  const p = load(dir);
  p.footageFolder = folder;
  await edit.scanFootage(p, progress);
  await multicam.detectCameras(p, dir, { onProgress: progress });
  return save(dir, p);
})));
handle('footage:rescan', dir => job('scan', progress => locked(dir, async () => {
  const p = load(dir);
  await edit.scanFootage(p, progress);
  await multicam.detectCameras(p, dir, { onProgress: progress });
  return save(dir, p);
})));
handle('music:folder', (dir, folder) => job('scan', progress => locked(dir, async () => {
  const p = load(dir);
  progress({ stage: 'Reading your music folder…' });
  await edit.scanMusic(p, folder || p.musicFolder);
  return save(dir, p);
})));
handle('path:check', f => { try { return fs.statSync(f).isDirectory(); } catch { return false; } });
handle('music:add', (dir, files) => locked(dir, async () => { const p = load(dir); await edit.addMusic(dir, p, files); return save(dir, p); }));

// "Put it together": find the cameras and line them up, pick the best takes (or just
// cut the pauses), choose angles, then build the first preview.
handle('edit:assemble', dir => job('assemble', async (progress, state) => {
  const s = settings.get();
  const step = (a, b) => x => progress({ stage: x.stage, pct: a + (x.pct || 0) * (b - a) });
  let p0 = await locked(dir, async () => {
    const p = load(dir);
    if (!p.clips.length) throw new Error('No videos in the footage folder yet.');
    await multicam.detectCameras(p, dir, { onProgress: step(0, 0.05) });
    if (p.musicFolder && fs.existsSync(p.musicFolder)) await edit.scanMusic(p, p.musicFolder);
    return save(dir, p);
  });
  // line up the side camera (cached per clip, so a second run is quick)
  const synced = multicam.sideClips(p0).length ? await multicam.sync(dir, p0, { onProgress: step(0, 0.1), isCancelled: () => state.cancelled }) : null;
  const script = (project.open(dir).docs['script.md'] || '').trim();
  const key = (s.elevenlabs || {}).apiKey;
  const takes = p0.cut.pickTakes !== false && key && claudeFound(s.claude);
  let picks = null, tr = null;
  if (takes) {
    tr = await transcript.elevenlabs(dir, p0, key, { onProgress: step(0.1, 0.2), isCancelled: () => state.cancelled });
    progress({ stage: 'Claude is picking your best takes…', pct: 0.2 });
    state.cancel = () => claude.cancelAll();
    picks = await claude.pickTakes(s.claude, p0, script, tr, multicam.mainClips(p0));
    if (state.cancelled) throw new Error('Cancelled');
  }
  const p = await locked(dir, async () => {
    const p = load(dir);
    if (synced) for (const c of p.clips) { const x = p0.clips.find(y => y.id === c.id); if (x) { c.camera = x.camera; if (x.alt) c.alt = x.alt; else delete c.alt; } }
    p.cameras = p0.cameras;
    if (p.segments.length) edit.snapshot(p, 'Before putting it together again');
    if (picks) p.segments = edit.takesToSegments(p, picks.takes, tr);
    else await edit.assemble(p, step(0.2, 0.3));
    multicam.autoAngles(p);
    p.revision = (p.revision || 0) + 1;
    const side = p.segments.filter(x => x.angle === 'side').length;
    p.lastRevision = { at: new Date().toISOString(), revision: p.revision,
      summary: [picks && picks.summary, synced && (synced.synced ? `Lined up the other camera with ${synced.synced} of ${synced.mains} main clips; ${side} cut${side === 1 ? '' : 's'} switch to the other camera.` : 'Could not line up the other camera with the main one by their sound, so only the main camera is used.')].filter(Boolean).join(' ') || null };
    return save(dir, p);
  });
  return preview(dir, p, progress, state, 0.3);
}));

handle('footage:camera', (dir, group, role) => locked(dir, async () => {
  const p = load(dir);
  p.cameras = p.cameras || {};
  if (role === 'main') for (const k of Object.keys(p.cameras)) p.cameras[k] = 'side';
  p.cameras[group] = role;
  // a folder choice replaces per-clip choices inside that folder
  for (const c of p.clips) if (multicam.groupOf(c) === group && p.clipCamera) delete p.clipCamera[c.id];
  await multicam.detectCameras(p, dir);
  for (const c of p.clips) delete c.alt;  // lined up again on the next Put it together
  return save(dir, p);
}));
// one clip: main camera or the other angle
handle('footage:clipCamera', (dir, id, role) => locked(dir, async () => {
  const p = load(dir);
  p.clipCamera = { ...(p.clipCamera || {}), [id]: role };
  const c = p.clips.find(x => x.id === id);
  if (c) c.camera = role;
  for (const x of p.clips) delete x.alt;
  return save(dir, p);
}));
handle('footage:groups', dir => { const p = load(dir); const g = {}; for (const c of p.clips) { const k = multicam.groupOf(c); g[k] = g[k] || { group: k, clips: 0, seconds: 0, role: (p.cameras || {})[k] || null }; g[k].clips++; g[k].seconds += c.duration || 0; } return Object.values(g); });

async function preview(dir, p, progress, state, offset = 0) {
  const b = new Builder(dir, p, { onProgress: x => progress({ stage: x.stage, pct: offset + (x.pct || 0) * (1 - offset) }) });
  state.cancel = () => b.cancel();
  const out = path.join(dir, '.iapyx', 'preview.mp4');
  const r = await b.build('preview', out);
  return locked(dir, () => {
    const cur = load(dir);
    cur.previewRevision = p.revision;
    cur.previewBuilt = Date.now();
    cur.previewLayout = { talk: +r.talk.toFixed(3), extras: r.extras, total: +r.duration.toFixed(3) };
    save(dir, cur);
    return { ...r, project: cur };
  });
}
async function matchRun(dir, progress, state) {
  const m = await colormatch.matchSide(dir, load(dir), { onProgress: x => progress({ stage: x.stage, pct: x.pct * 0.5 }), isCancelled: () => state.cancelled });
  const p = await locked(dir, () => { const p = load(dir); p.sideMatch = m; p.revision++; return save(dir, p); });
  const r = await preview(dir, p, x => progress({ stage: x.stage, pct: 0.5 + (x.pct || 0) * 0.5 }), state);
  const b = m.pairs.reduce((a, x) => a + x.before, 0) / m.pairs.length, a = m.pairs.reduce((s2, x) => s2 + x.after, 0) / m.pairs.length;
  return { ...r, summary: `matched ${m.pairs.length} stretches; average color difference ${b.toFixed(1)} -> ${a.toFixed(1)}` };
}
handle('color:matchSide', dir => job('preview', (progress, state) => matchRun(dir, progress, state)));
handle('preview:build', dir => job('preview', (progress, state) => preview(dir, load(dir), progress, state)));

handle('grade:still', (dir, at, g, which, cam) => {
  const p = load(dir);
  let where = edit.locate(p, at || 0) || { clip: p.clips[0], sourceTime: 1 };
  if (cam === 'side') {
    // the other camera at the same moment, or the middle of its first clip
    const sf = where.clip && multicam.sideFor(p, where.clip.id, where.sourceTime, where.sourceTime);
    const side = multicam.sideClips(p)[0];
    const match = sf && p.sideMatch && !p.sideMatch.off && which !== 'before' ? colormatch.matchFor(dir, p, where.clip.id, where.sourceTime) : null;
    where = sf ? { clip: sf.clip, sourceTime: where.sourceTime + sf.offset, match } : { clip: side, sourceTime: side ? side.duration / 2 : 1 };
    if (match) g = p.grade || {};
  }
  const out = path.join(dir, '.iapyx', 'stills', `${which || 'after'}.jpg`);
  return gradeStill(dir, p, { clip: where.clip && where.clip.id, time: where.sourceTime, match: where.match }, g, out).then(f => ({ file: f, t: Date.now() }));
});
handle('grade:presets', () => ({ presets: grade.PRESETS, keys: grade.KEYS, logs: grade.LOGS }));

// ---- review ----
handle('edit:cut', (dir, t0, t1) => locked(dir, () => {
  const p = load(dir);
  edit.snapshot(p, `Cut ${t0.toFixed(1)}-${t1.toFixed(1)} s`);
  edit.cutRange(p, t0, t1);
  p.revision++;
  return save(dir, p);
}));
// Fine-tune one part by hand: nudge its start or end, switch camera, or remove it.
handle('edit:segment', (dir, i, ch) => locked(dir, () => {
  const p = load(dir);
  const sg = p.segments[i];
  if (!sg) throw new Error('That part of the edit no longer exists.');
  const clip = p.clips.find(c => c.id === sg.clip);
  const label = `Fine-tune part ${i + 1}`;
  const last = (p.history || []).at(-1);
  if (!last || last.label !== label || Date.now() - Date.parse(last.at) > 120e3) edit.snapshot(p, label);
  if (ch.remove) {
    if (p.segments.length < 2) throw new Error("That's the only part left.");
    p.segments.splice(i, 1);
  } else {
    const nin = edit.round(Math.max(0, sg.in + (+ch.dIn || 0))), nout = edit.round(Math.min(clip ? clip.duration : sg.out, sg.out + (+ch.dOut || 0)));
    if (nout - nin < 0.2) throw new Error('That would make the part too short.');
    sg.in = nin; sg.out = nout;
    if (ch.fx) { const fx = edit.normFx({ ...(sg.fx || {}), ...ch.fx }); if (fx) sg.fx = fx; else delete sg.fx; }
    if (ch.angle === 'side') {
      if (!multicam.sideFor(p, sg.clip, sg.in, sg.out)) throw new Error("The other camera didn't record this part (or isn't lined up yet: press Find the other angle).");
      sg.angle = 'side';
    } else if (ch.angle === 'main') delete sg.angle;
    if (sg.angle === 'side' && !multicam.sideFor(p, sg.clip, sg.in, sg.out)) delete sg.angle;
  }
  p.revision++;
  return save(dir, p);
}));
// Find the other camera, line it up, and switch angles at the cuts of the current edit.
handle('edit:angles', dir => job('assemble', async (progress, state) => {
  const p0 = await locked(dir, async () => { const p = load(dir); await multicam.detectCameras(p, dir, { onProgress: progress }); return save(dir, p); });
  if (!multicam.sideClips(p0).length) throw new Error('Only one camera found. If you filmed with two, set the second camera\'s clips to "Other angle" on the Footage & music page.');
  const r = await multicam.sync(dir, p0, { onProgress: x => progress({ stage: x.stage, pct: (x.pct || 0) * 0.3 }), isCancelled: () => state.cancelled });
  const p = await locked(dir, async () => {
    const p = load(dir);
    for (const c of p.clips) { const x = p0.clips.find(y => y.id === c.id); if (x) { c.camera = x.camera; if (x.alt) c.alt = x.alt; else delete c.alt; } }
    edit.snapshot(p, 'Before switching camera angles');
    multicam.autoAngles(p);
    p.revision++;
    const side = p.segments.filter(x => x.angle === 'side').length;
    p.lastRevision = { at: new Date().toISOString(), revision: p.revision, summary: r.synced ? `Lined up the other camera with ${r.synced} of ${r.mains} main clips; ${side} part${side === 1 ? '' : 's'} now use the other angle.` : 'Could not line up the other camera with the main one by their sound.' };
    return save(dir, p);
  });
  return preview(dir, p, progress, state, 0.3);
}));
handle('edit:undo', dir => locked(dir, () => { const p = load(dir); edit.undo(p); return save(dir, p); }));

// Revise from notes. Notes about the inserts (the ending) go to Claude's insert editor,
// which can pick, check and order pictures; the rest go to the main revision.
async function reviseRun(dir, layer, progress, state) {
  const s = settings.get();
  const { project: p0, docs } = project.open(dir);
  const open = p0.notes.filter(n => n.resolvedIn == null && (!layer || n.layer === layer));
  if (!open.length) throw new Error('No open notes to revise from.');
  if (p0.previewRevision !== p0.revision) throw new Error('The preview is out of date. Build the preview first so the note times match what you watched.');
  progress({ stage: `Claude is reading ${open.length} note${open.length > 1 ? 's' : ''}…`, pct: 0.05 });
  const tracks = await trackProfiles(dir, p0);
  state.cancel = () => claude.cancelAll();
  // 1. the inserts
  let ins = { summary: '', handled: [] }, newInserts = null;
  if (!layer || layer === 'footage') {
    const pI = JSON.parse(JSON.stringify(p0));
    ins = await inserts.revise(dir, pI, open, { settings: s.claude, lib, tracks, onProgress: x => progress({ stage: x.stage, pct: 0.05 + (x.pct || 0) * 0.4 }), isCancelled: () => state.cancelled });
    if (ins.handled.length || ins.summary) newInserts = pI.inserts;
  }
  if (state.cancelled) throw new Error('Cancelled');
  const handledIds = new Set(ins.handled.map(n => n.id));
  const rest = open.filter(n => !handledIds.has(n.id));
  // 2. everything else
  let r = null;
  const catalog = lib.catalog({ exclude: [p0.footageFolder].filter(Boolean) });
  if (rest.length) {
    progress({ stage: `Claude is revising from ${rest.length} note${rest.length > 1 ? 's' : ''}…`, pct: 0.45 });
    const tr = transcript.load(dir, p0);
    const lines = Object.keys(tr).length ? transcript.linesForEdit(p0, tr) : [];
    const total0 = edit.totalLength(p0);
    r = await claude.revise(s.claude, p0, rest, docs['script.md'] || '', { lines, catalog, placements: edit.brollPlacements(p0), tracks, cues: cuesForClaude(p0, tracks, total0), layer, ending: ins.summary });
    if (state.cancelled) throw new Error('Cancelled');
  }
  const summary = [ins.summary, r && r.summary].filter(Boolean).join(' ');
  const p = await locked(dir, () => {
    const p = load(dir);
    if (p.revision !== p0.revision) throw new Error('The edit changed while Claude was working. Press Revise again.');
    edit.snapshot(p, 'Before revising from notes');
    if (r) {
      const e = edit.validateEdit(p, r);
      if (layer === 'angles' || layer === 'footage') { e.grade = p.grade; e.musicMix = p.musicMix; }
      if (layer === 'footage') e.segments = p.segments;
      Object.assign(p, e);
      if (catalog.length && Array.isArray(r.broll)) p.broll = edit.anchorBroll(p, r.broll, catalog);
      if (layer !== 'angles' && layer !== 'footage' && Array.isArray(r.cues) && ((p.musicPlan || []).length || r.cues.length)) p.musicPlan = edit.anchorCues(p, r.cues, tracks);
    }
    if (newInserts) p.inserts = newInserts;
    p.revision++;
    for (const a of [...ins.handled.map(n => ({ id: n.id, reply: n.reply, done: true })), ...((r && r.notes) || [])]) {
      const n = p.notes.find(x => x.id === a.id);
      if (!n) continue;
      n.reply = a.reply;
      if (a.done) n.resolvedIn = p.revision;
    }
    p.lastRevision = { at: new Date().toISOString(), summary, revision: p.revision };
    return save(dir, p);
  });
  return { summary, ...(await preview(dir, p, progress, state, 0.6)) };
}
handle('edit:revise', (dir, layer) => job('revise', (progress, state) => reviseRun(dir, layer, progress, state)));

handle('claude:titles', dir => { const { project: p, docs } = project.open(dir); return claude.titles(settings.get().claude, p, docs['script.md'] || '', docs['brief.md'] || ''); });
handle('claude:scriptNotes', dir => job('notes', async () => { const { project: p, docs } = project.open(dir); return claude.scriptNotes(settings.get().claude, p, docs['script.md'] || ''); }));

// ---- footage index (b-roll library) ----
handle('library:status', () => ({ ...lib.status(), roots: settings.get().footageRoots }));
handle('library:scan', () => job('libscan', async progress => {
  progress({ stage: 'Looking through your footage folders…' });
  return lib.scan(settings.get().footageRoots);
}));
handle('library:describe', (count, wait) => job('describe', async (progress, state) => {
  const s = settings.get();
  state.cancel = () => claude.cancelAll();
  return lib.describe(s.claude, { model: s.claude.indexModel, onProgress: progress, isCancelled: () => state.cancelled,
    limit: Math.max(1, +count || 300), waitOnLimit: !!wait });
}));
handle('library:clips', () => lib.catalog().sort((a, b) => String(b.date).localeCompare(String(a.date))));
handle('library:retry', () => { lib.retryFailed(); return lib.status(); });

// ---- transcripts + b-roll ----
handle('transcript:status', dir => { const p = load(dir); const t = transcript.load(dir, p); return { have: Object.keys(t).length, clips: p.clips.filter(c => c.hasAudio && c.camera !== 'side').length, source: (Object.values(t)[0] || {}).source || null }; });
handle('transcript:run', dir => job('transcribe', async (progress, state) => {
  const p = load(dir);
  const t = await transcript.elevenlabs(dir, p, (settings.get().elevenlabs || {}).apiKey, { onProgress: progress, isCancelled: () => state.cancelled });
  return { have: Object.keys(t).length };
}));
handle('broll:list', dir => {
  const p = load(dir);
  const thumbs = new Map(lib.catalog().map(c => [c.path.toLowerCase(), c.thumb]));
  return edit.brollPlacements(p).map(b => ({ ...b, thumb: thumbs.get(String(b.src).toLowerCase()) || null }));
});
handle('broll:find', (dir, request) => job('broll', async (progress, state) => {
  const s = settings.get();
  let p0 = load(dir);
  if (!p0.segments.length) throw new Error('Put the video together first.');
  let tr = transcript.load(dir, p0);
  if (p0.clips.some(c => c.hasAudio && c.camera !== 'side' && !tr[c.id])) {
    tr = await transcript.elevenlabs(dir, p0, (s.elevenlabs || {}).apiKey, { onProgress: x => progress({ stage: x.stage, pct: (x.pct || 0) * 0.3 }), isCancelled: () => state.cancelled });
  }
  const catalog = lib.catalog({ exclude: [p0.footageFolder].filter(Boolean) });
  progress({ stage: `Claude is matching your words to ${catalog.length} clips…`, pct: 0.35 });
  state.cancel = () => claude.cancelAll();
  const r = await claude.matchBroll(s.claude, p0, transcript.linesForEdit(p0, tr), catalog, { existing: edit.brollPlacements(p0), ask: request || '' });
  const p = await locked(dir, () => {
    const p = load(dir);
    if (p.revision !== p0.revision) throw new Error('The edit changed while Claude was working. Press Find b-roll again.');
    edit.snapshot(p, 'Before finding b-roll');
    p.broll = edit.anchorBroll(p, r.broll, catalog);
    p.revision++;
    p.lastRevision = { at: new Date().toISOString(), summary: r.summary, revision: p.revision };
    return save(dir, p);
  });
  return { summary: r.summary, count: p.broll.length, ...(await preview(dir, p, progress, state, 0.5)) };
}));
// ---- music: listen to each song, then let Claude score the cut ----
const absIn = (dir, f) => path.isAbsolute(f) ? f : path.join(dir, f);
async function trackProfiles(dir, p, progress = () => {}) {
  const out = [];
  const music = (p.music || []).filter(m => !m.skip && fs.existsSync(absIn(dir, m.src)));
  for (const [i, m] of music.entries()) {
    progress({ stage: `Listening to ${m.name} (${i + 1} of ${music.length})…` });
    const a = await musicfeat.analyzeCached(dir, absIn(dir, m.src));
    out.push({ ...m, duration: a.duration || m.duration, a, profile: musicfeat.describe(m.name, a) });
  }
  return out;
}
// cues as Claude sees them: song number instead of file path
const cuesForClaude = (p, tracks, total) => edit.cuePlacements(p, total).map(c => ({
  track: tracks.findIndex(t => t.src === c.track), at: c.at, end: c.end, trackIn: c.trackIn, level: c.level, fadeIn: c.fadeIn, fadeOut: c.fadeOut, why: c.why })).filter(c => c.track >= 0);
async function previewFrames(dir, total, n = 12) {
  const file = path.join(dir, '.iapyx', 'preview.mp4');
  const frames = [];
  for (let i = 0; i < n; i++) {
    const t = total * (i + 0.5) / n;
    try {
      const { out } = await media.run(media.ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-ss', t.toFixed(2), '-i', file,
        '-frames:v', '1', '-vf', 'scale=320:-2', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '6', '-'], { binary: true });
      if (out.length) frames.push({ t, data: out });
    } catch { /* skip this one */ }
  }
  return frames;
}
handle('music:analyze', dir => job('listen', async (progress, state) => {
  const tracks = await trackProfiles(dir, load(dir), x => { if (state.cancelled) throw new Error('Cancelled'); progress(x); });
  return tracks.map(t => ({ src: t.src, name: t.name, duration: t.duration, bpm: t.a.bpm, energy: t.a.loudness, brightness: t.a.brightness, sections: t.a.sections }));
}));
handle('music:cues', dir => edit.cuePlacements(load(dir)));
handle('music:score', (dir, request) => job('score', async (progress, state) => {
  const s = settings.get();
  let p0 = load(dir);
  if (!p0.segments.length) throw new Error('Put the video together first.');
  if (!(p0.music || []).some(m => !m.skip)) throw new Error('Tick at least one song on the Footage & music page first.');
  const tracks = await trackProfiles(dir, p0, x => progress({ ...x, pct: 0.05 }));
  if (state.cancelled) throw new Error('Cancelled');
  let tr = transcript.load(dir, p0);
  const key = (s.elevenlabs || {}).apiKey;
  if (key && p0.clips.some(c => c.hasAudio && c.camera !== 'side' && !tr[c.id])) {
    tr = await transcript.elevenlabs(dir, p0, key, { onProgress: x => progress({ stage: x.stage, pct: 0.1 + (x.pct || 0) * 0.15 }), isCancelled: () => state.cancelled });
  }
  if (p0.previewRevision !== p0.revision) { await preview(dir, p0, x => progress({ stage: x.stage, pct: 0.25 + (x.pct || 0) * 0.15 }), state); p0 = load(dir); }
  const total = edit.totalLength(p0);
  progress({ stage: 'Watching the cut…', pct: 0.42 });
  const frames = await previewFrames(dir, total);
  progress({ stage: `Claude is pairing ${tracks.length} song${tracks.length > 1 ? 's' : ''} with the video…`, pct: 0.45 });
  const lines = Object.keys(tr).length ? transcript.linesForEdit(p0, tr) : [];
  state.cancel = () => claude.cancelAll();
  const r = await claude.scoreMusic(s.claude, p0, { tracks, lines, frames, placements: edit.brollPlacements(p0), total, ask: request || '' });
  if (state.cancelled) throw new Error('Cancelled');
  const p = await locked(dir, () => {
    const p = load(dir);
    if (p.revision !== p0.revision) throw new Error('The edit changed while Claude was working. Press Match music again.');
    edit.snapshot(p, 'Before matching music');
    p.musicPlan = edit.anchorCues(p, r.cues, tracks, total);
    p.revision++;
    p.lastRevision = { at: new Date().toISOString(), summary: r.summary, revision: p.revision };
    return save(dir, p);
  });
  return { summary: r.summary, count: p.musicPlan.length, ...(await preview(dir, p, progress, state, 0.6)) };
}));
handle('music:clear', dir => locked(dir, () => {
  const p = load(dir);
  edit.snapshot(p, 'Before going back to songs in order');
  p.musicPlan = [];
  p.revision++;
  return save(dir, p);
}));
// ---- layer 3 inserts: which photos and clips ----
handle('inserts:items', (dir, id, opts) => locked(dir, async () => {
  const p = load(dir);
  const ins = (p.inserts || []).find(x => x.id === id);
  if (!ins) throw new Error('That insert no longer exists.');
  Object.assign(ins, opts || {});
  let items = [];
  if (ins.source === 'library') {
    const words = String(ins.query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error('Type what to look for, e.g. dad, or 2019 beach.');
    items = lib.catalog().filter(c => words.every(w => (c.desc + ' ' + (c.tags || []).join(' ') + ' ' + c.date + ' ' + c.path).toLowerCase().includes(w)))
      .sort((a, b) => String(a.date).localeCompare(String(b.date))).slice(0, 300).map(c => c.path);
  } else {
    if (!ins.folder || !fs.existsSync(ins.folder)) throw new Error('Pick the folder first.');
    items = media.walk(ins.folder).filter(f => ['image', 'video'].includes(media.kindOf(f)) && !/\.heic$/i.test(f) && !path.basename(f).startsWith('._'))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  }
  ins.items = items;
  p.revision++;
  return save(dir, p);
}));
// ---- layer 1: ums and uhs, listed so he can choose which to cut ----
async function fillerTranscripts(dir, p0, progress, state) {
  const s = settings.get();
  let tr = transcript.load(dir, p0);
  const need = p0.clips.some(c => c.hasAudio && c.camera !== 'side' && !(tr[c.id] && tr[c.id].source === 'elevenlabs'));
  if (need) {
    if (!(s.elevenlabs || {}).apiKey) throw new Error('Add your ElevenLabs key in Setup: the app needs word timings to find the ums.');
    tr = await transcript.elevenlabs(dir, p0, s.elevenlabs.apiKey, { onProgress: x => progress({ stage: x.stage, pct: (x.pct || 0) * 0.9 }), isCancelled: () => state.cancelled });
  }
  return tr;
}
handle('edit:fillersFind', dir => job('fillers', async (progress, state) => {
  const p0 = load(dir);
  if (!p0.segments.length) throw new Error('Put the video together first.');
  const tr = await fillerTranscripts(dir, p0, progress, state);
  return { list: edit.findFillers(load(dir), tr), revision: load(dir).revision };
}));
handle('edit:fillersCut', (dir, keys) => job('fillers', async (progress, state) => {
  const p0 = load(dir);
  const tr = await fillerTranscripts(dir, p0, progress, state);
  let n = 0;
  const p = await locked(dir, () => {
    const p = load(dir);
    edit.snapshot(p, 'Before cutting ums and uhs');
    n = edit.removeFillers(p, tr, { only: new Set(keys || []) });
    if (n) { p.revision++; p.lastRevision = { at: new Date().toISOString(), revision: p.revision, summary: `Cut out ${n} um${n === 1 ? '' : 's'} and uh${n === 1 ? '' : 's'}.` }; }
    else p.history.pop();
    return save(dir, p);
  });
  if (!n) return { project: p, count: 0 };
  return { count: n, ...(await preview(dir, p, progress, state, 0.2)) };
}));
// ---- layer 4: transitions and punch-ins ----
handle('touches:suggest', (dir, request, fromNotes) => job('touches', async (progress, state) => {
  const s = settings.get();
  const p0 = load(dir);
  if (!p0.segments.length) throw new Error('Put the video together first.');
  const notes = fromNotes ? p0.notes.filter(n => n.resolvedIn == null && n.layer === 'touches') : [];
  if (fromNotes && !notes.length) throw new Error('No open notes on this layer.');
  const tr = transcript.load(dir, p0);
  let acc = 0;
  const parts = p0.segments.map((sg, i) => {
    const t = tr[sg.clip];
    const text = t ? t.words.filter(w => w.end > sg.in && w.start < sg.out).map(w => w.w).join(' ') : '';
    const o = { part: i, start: acc, end: acc + edit.segLen(sg), angle: sg.angle === 'side' ? 'side camera' : 'main camera', fx: sg.fx || null, text };
    acc = o.end;
    return o;
  });
  progress({ stage: 'Claude is picking transitions and punch-ins…', pct: 0.1 });
  state.cancel = () => claude.cancelAll();
  const r = await claude.touches(s.claude, p0, parts, { notes, ask: request || '' });
  if (state.cancelled) throw new Error('Cancelled');
  const p = await locked(dir, () => {
    const p = load(dir);
    if (p.revision !== p0.revision) throw new Error('The edit changed while Claude was working. Try again.');
    edit.snapshot(p, 'Before adding touches');
    p.segments.forEach(sg => delete sg.fx);
    for (const t of r.touches || []) {
      const sg = p.segments[t.part];
      const fx = sg && edit.normFx(t);
      if (fx) sg.fx = fx;
    }
    p.revision++;
    for (const a of r.notes || []) {
      const n = p.notes.find(x => x.id === a.id);
      if (!n) continue;
      n.reply = a.reply;
      if (a.done) n.resolvedIn = p.revision;
    }
    p.lastRevision = { at: new Date().toISOString(), summary: r.summary, revision: p.revision };
    return save(dir, p);
  });
  return { summary: r.summary, ...(await preview(dir, p, progress, state, 0.3)) };
}));
// His own clip (e.g. a screen recording) as b-roll, at a preview time or at a moment of
// the talking head (clip + source second). It's pinned: Claude works around it.
async function addOwnBroll(dir, o) {
  if (!o.file || !fs.existsSync(o.file)) throw new Error('Pick a video or photo file.');
  const info = await media.probe(o.file).catch(() => ({}));
  const photo = media.kindOf(o.file) === 'image';
  return locked(dir, () => {
    const p = load(dir);
    const a = o.clip ? { clip: o.clip, t: +o.t } : edit.anchorAt(p, Math.max(0, +o.at || 0));
    if (!a || !p.clips.some(c => c.id === a.clip)) throw new Error("That moment isn't in the edit.");
    const dur = Math.max(1, Math.min(+o.dur || (photo ? 5 : info.duration || 8), photo ? 30 : info.duration || 600));
    edit.snapshot(p, 'Before adding your clip');
    p.broll = (p.broll || []).filter(b => !(b.custom && b.src === o.file));
    p.broll.push({ id: 'b' + Math.random().toString(36).slice(2, 8), clip: a.clip, t: edit.round(a.t), dur: edit.round(dur), src: o.file, srcIn: photo ? 0 : Math.max(0, +o.srcIn || 0),
      why: String(o.why || path.basename(o.file)).slice(0, 200), desc: String(o.why || path.basename(o.file)), custom: true, fit: o.fit || 'whole', ...(photo ? { photo: true } : {}) });
    p.revision++;
    return save(dir, p);
  });
}
handle('broll:addFile', (dir, o) => addOwnBroll(dir, o));

handle('broll:remove', (dir, id) => locked(dir, () => {
  const p = load(dir);
  edit.snapshot(p, 'Before removing b-roll');
  p.broll = (p.broll || []).filter(b => b.id !== id);
  p.revision++;
  return save(dir, p);
}));

// ---- render ----
handle('render:profiles', () => Object.keys(PROFILES));
handle('render:start', dir => job('render', async (progress, state) => {
  const p = load(dir);
  const b = new Builder(dir, p, { onProgress: progress });
  state.cancel = () => b.cancel();
  const name = `${(p.workingTitle || p.name).replace(/[<>:"/\\|?*]+/g, '-').trim()} - ${p.render.profile.split(' (')[0]}.mp4`;
  return b.build('final', path.join(dir, 'exports', name));
}));
handle('render:exports', dir => {
  const d = path.join(dir, 'exports');
  return fs.existsSync(d) ? fs.readdirSync(d).filter(f => /\.mp4$/i.test(f) && !/\.part\.mp4$/i.test(f)).map(f => ({ path: path.join(d, f), name: f, mtime: fs.statSync(path.join(d, f)).mtimeMs })).sort((a, b) => b.mtime - a.mtime) : [];
});
handle('render:info', dir => { const p = load(dir); return { duration: edit.totalLength(p) + endCardLength(p) }; });

// ---- archive ----
handle('archive:plan', dir => { const r = archive.plan(dir, load(dir), settings.get()); delete r.jobs; return r; });
handle('archive:run', dir => job('archive', async (progress, state) => {
  const p = load(dir);
  const r = await archive.run(dir, p, settings.get(), { onProgress: progress, isCancelled: () => state.cancelled });
  await locked(dir, () => {
    const cur = load(dir);
    cur.archived = r;
    save(dir, cur);
    fs.copyFileSync(path.join(dir, 'project.json'), path.join(r.projectDest, 'project.json'));
  });
  return r;
}));
handle('archive:cacheSize', dir => {
  let n = 0;
  const walk = d => { try { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const q = path.join(d, e.name); e.isDirectory() ? walk(q) : (n += fs.statSync(q).size); } } catch { /* none */ } };
  walk(path.join(dir, '.iapyx'));
  return n;
});
// Only the rebuildable cache, only when asked from the Archive page.
handle('archive:clearCache', dir => { fs.rmSync(path.join(dir, '.iapyx'), { recursive: true, force: true }); fs.mkdirSync(path.join(dir, '.iapyx')); return true; });

handle('media:probe', f => media.probe(f));
