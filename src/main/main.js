// Electron main process: window, IPC, and long-running jobs (scan, transcribe,
// generate, render). All file work happens here; the UI only asks.
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const settings = require('../core/settings');
const project = require('../core/project');
const media = require('../core/media');
const ai = require('../core/ai');
const claude = require('../core/claude');
const { render, PROFILES, chapters, timelineDuration } = require('../core/render');

let win;
const jobs = new Map(); // id -> { cancel }

function createWindow() {
  win = new BrowserWindow({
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
  createWindow();
  // Dev/test hook: IAPYX_SCREENSHOT=out.png [IAPYX_STAGE=edit IAPYX_PROJECT=dir] captures the window and quits.
  if (process.env.IAPYX_SCREENSHOT) {
    win.webContents.on('console-message', (_e, level, msg) => console.log('[renderer]', msg));
    win.webContents.once('did-finish-load', async () => {
      await new Promise(r => setTimeout(r, 1500));
      if (process.env.IAPYX_PROJECT) {
        await win.webContents.executeJavaScript(`openProject(${JSON.stringify(process.env.IAPYX_PROJECT)}).then(() => go(${JSON.stringify(process.env.IAPYX_STAGE || 'title')}))`);
      }
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.IAPYX_SCREENSHOT, img.toPNG());
        app.quit();
      }, +(process.env.IAPYX_WAIT || 3000));
    });
  }
});
app.on('window-all-closed', () => app.quit());

const send = (ch, data) => { if (win && !win.isDestroyed()) win.webContents.send(ch, data); };
const handle = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => fn(...args));

// Start a background job; progress goes to the 'job' channel.
function job(kind, fn) {
  const id = kind + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const state = { cancelled: false, cancel: null };
  jobs.set(id, state);
  const progress = p => send('job', { id, kind, ...p });
  progress({ stage: 'Starting', pct: 0 });
  Promise.resolve()
    .then(() => fn(progress, state))
    .then(result => send('job', { id, kind, done: true, result }))
    .catch(e => send('job', { id, kind, done: true, error: e.message || String(e) }))
    .finally(() => jobs.delete(id));
  return id;
}
handle('job:cancel', id => { const j = jobs.get(id); if (j) { j.cancelled = true; if (j.cancel) j.cancel(); } });

// ---- settings / setup ----
handle('settings:get', () => ({ ...settings.get(), userData: settings.dir }));
handle('settings:set', patch => settings.set(patch));
handle('ai:status', () => ai.status());
handle('ai:importWorkflow', async task => {
  const r = await dialog.showOpenDialog(win, { title: `ComfyUI workflow for ${task} (exported with "Export (API)")`, filters: [{ name: 'Workflow JSON', extensions: ['json'] }], properties: ['openFile'] });
  if (r.canceled) return null;
  const wf = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
  if (wf.nodes && wf.links) throw new Error('That is a regular workflow file. In ComfyUI use Workflow > Export (API) instead.');
  const dest = settings.workflowFile(task);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(wf, null, 2));
  return dest;
});
handle('ollama:pull', model => job('pull', async progress => {
  const { Ollama } = require('../core/ai/ollama');
  await new Ollama(settings.get().ollamaUrl).pull(model, progress);
  return { model };
}));
handle('whisper:install', () => job('install', progress => new Promise((resolve, reject) => {
  const p = spawn(settings.get().pythonPath, ['-m', 'pip', 'install', '--upgrade', 'faster-whisper'], { windowsHide: true });
  p.stdout.on('data', d => progress({ stage: String(d).trim().split('\n').pop().slice(0, 120) }));
  p.stderr.on('data', d => progress({ stage: String(d).trim().split('\n').pop().slice(0, 120) }));
  p.on('error', e => reject(new Error('Python not found. Install Python 3.10+ from python.org (tick "Add to PATH"). ' + e.message)));
  p.on('close', c => (c === 0 ? resolve({ ok: true }) : reject(new Error('pip install failed'))));
})));

// ---- dialogs / shell ----
handle('dialog:folder', async (title, defaultPath) => {
  const r = await dialog.showOpenDialog(win, { title, defaultPath, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
handle('dialog:files', async (title, kinds) => {
  const ext = { image: ['jpg', 'jpeg', 'png', 'webp', 'bmp'], audio: ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'aac', 'webm'], video: ['mp4', 'mov', 'mkv', 'm4v', 'webm'] };
  const r = await dialog.showOpenDialog(win, { title, properties: ['openFile', 'multiSelections'], filters: [{ name: kinds.join(', '), extensions: kinds.flatMap(k => ext[k] || []) }] });
  return r.canceled ? [] : r.filePaths;
});
handle('shell:open', p => shell.openPath(p));
handle('shell:show', p => shell.showItemInFolder(p));
handle('shell:external', u => /^https?:\/\//.test(u) && shell.openExternal(u));

// ---- projects ----
const recentsFile = () => path.join(settings.dir, 'recent.json');
handle('project:recents', () => project.recents(recentsFile()));
handle('project:create', (dir, name) => { const p = project.create(dir, name); project.recents(recentsFile(), dir); return p; });
handle('project:open', dir => { const p = project.open(dir); project.recents(recentsFile(), dir); return p; });
handle('project:save', (dir, p) => project.save(dir, p));
handle('project:saveText', (dir, name, text) => project.saveText(dir, name, text));
handle('project:saveLibrary', (dir, lib) => project.saveLibrary(dir, lib));
handle('project:shoots', () => project.listShoots(settings.get().footageRoots));
handle('project:scan', dir => job('scan', progress => project.scan(dir, p => progress({ stage: `Scanning ${p.i}/${p.n}: ${path.basename(p.file)}`, pct: p.i / p.n }))));
handle('project:assets', (dir, sub) => {
  const d = path.join(dir, 'assets', sub);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).filter(f => !f.startsWith('.')).map(f => {
    const p = path.join(d, f); const st = fs.statSync(p);
    return { path: p, name: f, kind: media.kindOf(p), mtime: st.mtimeMs, size: st.size };
  }).filter(x => x.kind).sort((a, b) => b.mtime - a.mtime);
});
handle('project:importAssets', (dir, sub, files) => {
  const d = path.join(dir, 'assets', sub); fs.mkdirSync(d, { recursive: true });
  return files.map(f => { const dest = require('../core/ai/comfyui').uniq(path.join(d, path.basename(f))); fs.copyFileSync(f, dest); return dest; });
});
handle('project:transcripts', dir => {
  const d = path.join(dir, '.iapyx', 'transcripts');
  return fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)) : [];
});
handle('project:transcript', (dir, id) => { try { return JSON.parse(fs.readFileSync(path.join(dir, '.iapyx', 'transcripts', id + '.json'), 'utf8')); } catch { return null; } });

// Voiceover takes recorded in the app (webm/opus from the mic).
handle('voice:save', (dir, bytes, ext) => {
  const d = path.join(dir, 'assets', 'voiceover'); fs.mkdirSync(d, { recursive: true });
  const n = fs.readdirSync(d).filter(f => f.startsWith('take')).length + 1;
  const f = path.join(d, `take${String(n).padStart(2, '0')}_${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.${ext || 'webm'}`);
  fs.writeFileSync(f, Buffer.from(bytes));
  return f;
});

// ---- media ----
handle('media:probe', f => media.probe(f));
handle('media:speech', (f, duration, opts) => media.speechRanges(f, duration, opts));
handle('media:proxy', (dir, item) => job('proxy', async progress => {
  const out = path.join(dir, '.iapyx', 'proxies', item.id + '.mp4');
  await media.proxy(item.path, out, f => progress({ stage: 'Making preview copy of ' + item.name, pct: f }));
  return { id: item.id, proxy: out };
}));
handle('media:profiles', () => PROFILES);

// ---- AI ----
handle('ai:transcribe', (dir, items) => job('transcribe', async progress => {
  let n = 0;
  for (const it of items) {
    progress({ stage: `Transcribing ${++n}/${items.length}: ${it.name}`, pct: (n - 1) / items.length });
    await ai.transcribe(it.path, path.join(dir, '.iapyx', 'transcripts', it.id + '.json'));
  }
  return { count: items.length };
}));
const OUT = { music: 'music', image: 'thumbnails', video: 'generated' };
handle('ai:generate', (dir, task, params) => job('gen-' + task, async (progress, state) => {
  const sub = params.sub || OUT[task];
  const files = await ai.generate(task, params, path.join(dir, 'assets', sub), { onProgress: progress, isCancelled: () => state.cancelled });
  return { files, task, params };
}));
handle('ai:write', (dir, messages) => job('write', async (progress, state) => {
  const ctrl = new AbortController();
  state.cancel = () => ctrl.abort();
  let text = '';
  const out = await ai.write(messages, { dir, signal: ctrl.signal, onToken: t => { text += t; progress({ token: t }); } });
  return { text: out || text };
}));
handle('claude:ask', (dir, prompt) => job('claude', async (progress, state) => {
  const { proc, promise } = claude.ask(dir, prompt, { onEvent: e => progress({ event: e }) });
  state.cancel = () => proc.kill();
  return { text: await promise };
}));

// ---- render ----
handle('render:start', (dir, p, profileName) => job('render', async (progress, state) => {
  const { renderer, promise } = render(dir, p, { profileName, onProgress: progress, onLog: s => progress({ log: s }) });
  state.cancel = () => renderer.cancel();
  return promise;
}));
handle('render:info', p => ({ duration: timelineDuration(p), chapters: chapters(p) }));
handle('render:exports', dir => {
  const d = path.join(dir, 'exports');
  return fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith('.mp4')).map(f => ({ path: path.join(d, f), name: f, mtime: fs.statSync(path.join(d, f)).mtimeMs })).sort((a, b) => b.mtime - a.mtime) : [];
});

// ---- wrap-up: copy (never delete) ----
handle('wrap:copy', (src, dest) => job('copy', async progress => {
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.iapyx') continue; const p = path.join(d, e.name); e.isDirectory() ? walk(p) : files.push(p); } };
  walk(src);
  let copied = 0, skipped = 0, i = 0;
  for (const f of files) {
    const to = path.join(dest, path.relative(src, f));
    progress({ stage: `Copying ${++i}/${files.length}: ${path.basename(f)}`, pct: i / files.length });
    const a = fs.statSync(f);
    if (fs.existsSync(to)) { const b = fs.statSync(to); if (b.size === a.size && b.mtimeMs >= a.mtimeMs) { skipped++; continue; } }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(f, to);
    fs.utimesSync(to, a.atime, a.mtime);
    copied++;
  }
  const log = path.join(src, 'wrapup-log.txt');
  fs.appendFileSync(log, `${new Date().toISOString()}  copied ${copied}, unchanged ${skipped} -> ${dest}\n`);
  return { copied, skipped, dest };
}));
handle('wrap:clearScratch', dir => { fs.rmSync(path.join(dir, '.iapyx', 'work'), { recursive: true, force: true }); return true; });
handle('wrap:logShoots', (dir, text) => { fs.writeFileSync(path.join(dir, 'shoots.txt'), text); return path.join(dir, 'shoots.txt'); });
