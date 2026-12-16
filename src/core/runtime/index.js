// The app's own local-AI runtime. Nothing for the user to install by hand:
//
//   <app data>/runtime/
//     uv/            uv (Astral's single-file Python manager), downloaded once
//     python/        a private Python 3.12 that uv downloads (does not touch any system Python)
//     ace-step/      ACE-Step 1.5 source (run from source, no venv)
//     checkpoints/   ACE-Step music models
//     models/        Hugging Face models (image, video, writing, captions)
//
// One click installs ACE-Step's locked dependencies (CUDA 12.8 PyTorch, which supports
// RTX 50-series cards) plus faster-whisper straight into that private Python. Two
// local processes then serve everything:
//   - ACE-Step's own API server for music (started on first use)
//   - scripts/worker.py for images, video, writing and transcription (one model in
//     VRAM at a time)
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');
const settings = require('../settings');

const ACE_REF = 'main';
const RUNTIME_VERSION = 3; // 2: no venvs; 3: signed python.org Python on Windows (Smart App Control)
const SCRIPTS = path.join(__dirname, '..', '..', '..', 'scripts').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);

const root = () => path.join(settings.dir, 'runtime');
const P = {
  get root() { return root(); },
  get uvDir() { return path.join(root(), 'uv'); },
  get uv() { return path.join(root(), 'uv', process.platform === 'win32' ? 'uv.exe' : 'uv'); },
  get ace() { return path.join(root(), 'ace-step'); },
  get python() { return findBasePython() || path.join(root(), 'python', 'missing'); },
  get checkpoints() { return path.join(root(), 'checkpoints'); },
  get models() { return path.join(root(), 'models'); },
  get ready() { return path.join(root(), 'ready.json'); }
};

// The full-version folder uv installs, e.g. python/cpython-3.12.12-windows-x86_64-none/python.exe
// (not the "cpython-3.12-..." minor-version link next to it).
// On Windows we use python.org's official build from its NuGet package instead: every
// file in it is signed by the Python Software Foundation, which Smart App Control
// requires (it blocked unsigned .pyd files in uv's build).
const WIN_PY_VERSION = '3.12.10';
const winPyDir = () => path.join(root(), 'python-win', WIN_PY_VERSION);
let pyCache = null;
function findBasePython() {
  if (pyCache && fs.existsSync(pyCache)) return pyCache;
  if (process.platform === 'win32') {
    const exe = path.join(winPyDir(), 'tools', 'python.exe');
    return fs.existsSync(exe) ? (pyCache = exe) : null;
  }
  const d = path.join(root(), 'python');
  let dirs = [];
  try { dirs = fs.readdirSync(d).filter(n => /^cpython-3\.12\.\d+/.test(n)).sort().reverse(); } catch { return null; }
  for (const n of dirs) {
    const exe = process.platform === 'win32' ? path.join(d, n, 'python.exe') : path.join(d, n, 'bin', 'python3.12');
    if (fs.existsSync(exe)) return (pyCache = exe);
  }
  return null;
}

function env(extra = {}) {
  return {
    ...process.env,
    UV_PYTHON_INSTALL_DIR: path.join(root(), 'python'),
    UV_CACHE_DIR: path.join(root(), 'uv-cache'),
    UV_PYTHON_PREFERENCE: 'only-managed',
    HF_HOME: P.models,
    IAPYX_MODELS: P.models,
    HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
    ...(settings.get().keys && settings.get().keys.huggingface ? { HF_TOKEN: settings.get().keys.huggingface } : {}),
    HF_HUB_DISABLE_TELEMETRY: '1',
    ACESTEP_CHECKPOINTS_DIR: P.checkpoints,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
    // ACE-Step and its bundled nano-vllm run from source instead of being built/installed
    PYTHONPATH: [P.ace, path.join(P.ace, 'acestep', 'third_parts', 'nano-vllm')].join(path.delimiter),
    ...extra
  };
}

function status() {
  let ready = null;
  try { ready = JSON.parse(fs.readFileSync(P.ready, 'utf8')); } catch { /* not installed */ }
  return { installed: !!ready && ready.version === RUNTIME_VERSION && fs.existsSync(P.python), info: ready, root: root() };
}

// ---------- install ----------
function uvAsset() {
  const a = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'win32') return `uv-${a}-pc-windows-msvc.zip`;
  if (process.platform === 'darwin') return `uv-${a}-apple-darwin.tar.gz`;
  return `uv-${a}-unknown-linux-gnu.tar.gz`;
}

async function download(url, dest, onProgress) {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`Download failed (${r.status}): ${url}`);
  const total = +r.headers.get('content-length') || 0;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const out = fs.createWriteStream(dest);
  let got = 0;
  for await (const chunk of r.body) {
    got += chunk.length;
    if (!out.write(chunk)) await new Promise(res => out.once('drain', res));
    if (onProgress) onProgress(total ? got / total : null, got);
  }
  await new Promise((res, rej) => out.end(err => (err ? rej(err) : res())));
}

// tar ships with Windows 10+ and reads .zip too.
function extract(archive, dir) {
  fs.mkdirSync(dir, { recursive: true });
  return exec('tar', ['-xf', archive, '-C', dir]);
}

// Windows Smart App Control blocks unsigned DLLs. Turn its cryptic error into advice.
const SAC_RE = /Application Control policy has blocked|os error 4551/i;
function sacError(detail) {
  return new Error('Windows Smart App Control blocked a file the local AI needs.\n\n' +
    'Some AI libraries (PyTorch, NumPy) ship files without a code signature, and Smart App Control refuses to load those. ' +
    'Your options: use the cloud options in AI setup for music, images and video, or turn Smart App Control off in ' +
    'Windows Security > App & browser control (Windows only lets you turn it back on by resetting the PC).\n\nDetail: ' + String(detail).slice(-400));
}

function exec(bin, args, { cwd, extraEnv, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, env: env(extraEnv), windowsHide: true });
    let tail = '';
    const feed = d => {
      const s = String(d); tail = (tail + s).slice(-4000);
      if (onLine) s.split(/\r?\n|\r/).map(x => x.trim()).filter(Boolean).forEach(onLine);
    };
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.on('error', e => reject(SAC_RE.test(e.message) ? sacError(e.message) : e));
    p.on('close', c => (c === 0 ? resolve(tail) : reject(SAC_RE.test(tail) ? sacError(tail) : new Error(`${path.basename(bin)} ${args[0]} failed (${c}):\n${tail.slice(-1500)}`))));
  });
}

function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) { const r = findFile(p, name); if (r) return r; }
  }
  return null;
}

// One-click install. progress({ stage, pct })
async function install(progress, isCancelled = () => false) {
  const tmp = path.join(root(), 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  const check = () => { if (isCancelled()) throw new Error('Cancelled'); };

  // 1. uv
  if (!fs.existsSync(P.uv)) {
    const asset = uvAsset();
    const file = path.join(tmp, asset);
    await download(`https://github.com/astral-sh/uv/releases/latest/download/${asset}`, file, f => progress({ stage: 'Downloading uv (Python manager)', pct: f == null ? null : f * 0.05 }));
    const x = path.join(tmp, 'uv-x');
    await extract(file, x);
    const bin = findFile(x, path.basename(P.uv));
    if (!bin) throw new Error('uv archive did not contain ' + path.basename(P.uv));
    fs.mkdirSync(P.uvDir, { recursive: true });
    fs.copyFileSync(bin, P.uv);
    if (process.platform !== 'win32') fs.chmodSync(P.uv, 0o755);
  }
  check();

  // 2. ACE-Step 1.5 source
  if (!fs.existsSync(path.join(P.ace, 'pyproject.toml'))) {
    const file = path.join(tmp, 'ace-step.tar.gz');
    await download(`https://codeload.github.com/ace-step/ACE-Step-1.5/tar.gz/${ACE_REF}`, file, (f, got) => progress({ stage: `Downloading ACE-Step 1.5 (${(got / 1e6).toFixed(0)} MB)`, pct: 0.05 + (f || 0) * 0.05 }));
    const x = path.join(tmp, 'ace-x');
    fs.rmSync(x, { recursive: true, force: true });
    await extract(file, x);
    const top = fs.readdirSync(x).find(n => fs.existsSync(path.join(x, n, 'pyproject.toml')));
    if (!top) throw new Error('ACE-Step download looks wrong (no pyproject.toml).');
    fs.renameSync(path.join(x, top), P.ace);
  }
  check();

  // 3. A private Python 3.12 (python-build-standalone, signed by the PSF on Windows).
  //
  // No virtual environments and no build environments: on Windows 11 with Smart App
  // Control on (the default for new PCs) the unsigned python.exe launchers that venvs
  // create are blocked ("An Application Control policy has blocked this file").
  // So everything installs straight into this base Python, which runs fine.
  if (process.platform === 'win32') {
    if (!findBasePython()) {
      const pkg = path.join(tmp, `python.${WIN_PY_VERSION}.nupkg`);
      await download(`https://api.nuget.org/v3-flatcontainer/python/${WIN_PY_VERSION}/python.${WIN_PY_VERSION}.nupkg`, pkg,
        f => progress({ stage: 'Downloading Python 3.12 from python.org', pct: 0.1 + (f || 0) * 0.02 }));
      const zip = pkg.replace(/\.nupkg$/, '.zip'); // tar picks the format from the content, the name just helps
      fs.copyFileSync(pkg, zip);
      await extract(zip, winPyDir());
    }
  } else {
    progress({ stage: 'Downloading a private Python 3.12', pct: 0.1 });
    await exec(P.uv, ['python', 'install', '3.12'], { cwd: root() });
  }
  pyCache = null;
  const py = findBasePython();
  if (!py) throw new Error('Python 3.12 download finished but python was not found in ' + path.join(root(), 'python'));
  check();

  // 4. ACE-Step's exact, tested dependency versions (from its uv.lock), minus the
  //    project itself and nano-vllm, which run from source via PYTHONPATH.
  const req = path.join(tmp, 'requirements.txt');
  await exec(P.uv, ['export', '--frozen', '--no-emit-project', '--no-emit-package', 'nano-vllm', '--no-hashes', '--no-dev', '--no-header', '--format', 'requirements-txt', '-o', req], { cwd: P.ace });
  const pip = (args, label, from, to) => {
    let n = 0;
    return exec(P.uv, ['pip', 'install', '--python', py, '--break-system-packages', '--no-build-isolation',
      '--index-strategy', 'unsafe-best-match', '--extra-index-url', 'https://download.pytorch.org/whl/cu128', ...args], {
      cwd: root(),
      onLine: l => progress({ stage: `${label}: ${l.slice(0, 90)}`, pct: Math.min(to, from + (++n / 400) * (to - from)) })
    });
  };
  await pip(['setuptools<72', 'wheel', 'hatchling'], 'Preparing Python', 0.12, 0.14);
  check();
  await pip(['-r', req], 'Installing PyTorch and AI libraries (a few GB, first time only)', 0.14, 0.85);
  check();

  // 5. Extras for captions and video export
  await pip(['faster-whisper>=1.1', 'imageio>=2.34', 'imageio-ffmpeg>=0.5', 'ftfy', 'yt-dlp[default]'], 'Adding captions, video export and song links', 0.86, 0.92);

  // 5. Sanity check: can Python see the GPU?
  progress({ stage: 'Checking the GPU from Python', pct: 0.95 });
  const out = await exec(P.python, ['-c', 'import ctypes, numpy, torch, json; print(json.dumps({"torch": torch.__version__, "cuda": torch.cuda.is_available(), "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None}))']);
  const info = JSON.parse(out.trim().split('\n').pop());
  fs.writeFileSync(P.ready, JSON.stringify({ version: RUNTIME_VERSION, aceRef: ACE_REF, python: py, installed: new Date().toISOString(), ...info }, null, 2));
  fs.rmSync(tmp, { recursive: true, force: true });
  progress({ stage: 'Local AI ready', pct: 1 });
  return info;
}

// ---------- model files on disk ----------
// One plain folder per model (no HF cache symlinks: Windows needs admin for those).
function hfDir(repo) { return path.join(P.models, repo.replace('/', '--')); }
function dirSize(d) {
  let n = 0;
  const walk = x => { let es = []; try { es = fs.readdirSync(x, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(x, e.name); if (e.isDirectory()) walk(p); else { try { n += fs.lstatSync(p).size; } catch { /* gone */ } } } };
  walk(d); return n;
}
function hasModel(task, model) {
  if (task === 'music' && model.includes('/')) return fs.existsSync(path.join(hfDir(model), '.iapyx-complete'));
  if (task === 'music') return fs.existsSync(path.join(P.checkpoints, model)) && fs.existsSync(path.join(P.checkpoints, 'vae'));
  const repo = task === 'transcribe' ? `Systran/faster-whisper-${model}` : model;
  return fs.existsSync(path.join(hfDir(repo), '.iapyx-complete'));
}

// Download ACE-Step models with its own downloader; show progress by folder size.
async function downloadMusicModel(model, progress, approxGb = 10) {
  const t = setInterval(() => { const gb = dirSize(P.checkpoints) / 1e9; progress({ stage: `Downloading music model (${gb.toFixed(1)} of ~${approxGb} GB, first time only)`, pct: Math.min(0.99, gb / approxGb) }); }, 2000);
  try {
    if (!fs.existsSync(path.join(P.checkpoints, 'vae'))) await exec(P.python, ['-m', 'acestep.model_downloader', '--model', 'main', '--dir', P.checkpoints], { cwd: P.ace });
    if (!fs.existsSync(path.join(P.checkpoints, model))) await exec(P.python, ['-m', 'acestep.model_downloader', '--model', model, '--dir', P.checkpoints, '--skip-main'], { cwd: P.ace });
  } finally { clearInterval(t); }
}

// ---------- music server (ACE-Step API) ----------
let music = null; // { proc, port, model, ready }

function freePort() {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
}

async function musicServer(model, progress) {
  if (music && music.model === model && music.proc.exitCode === null) { await music.ready; return music; }
  stopMusic();
  const port = await freePort();
  const proc = spawn(P.python, ['-m', 'acestep.api_server'], {
    cwd: P.ace, windowsHide: true,
    env: env({
      ACESTEP_API_HOST: '127.0.0.1', ACESTEP_API_PORT: String(port), ACESTEP_CONFIG_PATH: model,
      ACESTEP_LM_BACKEND: 'pt', ACESTEP_OFFLOAD_TO_CPU: 'true', ACESTEP_TMPDIR: path.join(root(), 'tmp-music')
    })
  });
  let log = '';
  fs.mkdirSync(path.join(root(), 'logs'), { recursive: true });
  const logFile = fs.createWriteStream(path.join(root(), 'logs', 'music.log'));
  const onLog = d => { log = (log + d).slice(-4000); logFile.write(d); };
  proc.stdout.on('data', onLog);
  proc.stderr.on('data', onLog);
  proc.on('close', () => logFile.end());
  const url = `http://127.0.0.1:${port}`;
  music = { proc, port, model, url, tail: () => log };
  music.ready = (async () => {
    for (let i = 0; i < 600; i++) {
      if (proc.exitCode !== null) throw (SAC_RE.test(log) ? sacError(log) : new Error('Music engine stopped while starting:\n' + log.slice(-1200)));
      try { const r = await fetch(url + '/health', { signal: AbortSignal.timeout(2000) }); if (r.ok) return; } catch { /* starting */ }
      // Loading takes about a minute on a 5090: estimate so the bar moves (capped below 100%).
      if (progress) progress({ stage: `Loading the music engine (${i}s, about a minute the first time)`, pct: Math.min(0.95, i / 65) });
      await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('Music engine did not start in 10 minutes:\n' + log.slice(-1200));
  })();
  await music.ready;
  return music;
}
function stopMusic() { if (music) { try { music.proc.kill(); } catch { /* gone */ } music = null; } }

// ---------- worker (images, video, writing, captions) ----------
let worker = null;
const pending = new Map();
let seq = 0;

function startWorker() {
  if (worker && worker.exitCode === null) return worker;
  const w = worker = spawn(P.python, [path.join(SCRIPTS, 'worker.py')], { cwd: P.ace, env: env(), windowsHide: true });
  let buf = '', errTail = '';
  w.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.ready) { w.ready = true; continue; }
      const p = pending.get(m.id); if (!p) continue;
      if (m.error) {
        pending.delete(m.id); p.reject(SAC_RE.test(m.error) ? sacError(m.error) : new Error(m.error));
        // A failed task can leave download threads or GPU memory behind: start fresh next time.
        if (worker === w) worker = null;
        try { w.kill(); } catch { /* gone */ }
      } else if (m.done) { pending.delete(m.id); p.resolve(m.result); } else p.onEvent(m);
    }
  });
  w.stderr.on('data', d => { errTail = (errTail + d).slice(-3000); });
  w.on('close', code => {
    for (const [id, p] of pending) if (p.w === w) { pending.delete(id); p.reject(SAC_RE.test(errTail) ? sacError(errTail) : new Error(code === null ? 'An earlier AI task failed, so this one was stopped. Try again.' : `AI worker stopped (${code}).\n${errTail.slice(-1200)}`)); }
    if (worker === w) worker = null;
  });
  return w;
}

const OP_LABELS = { write: 'writing', preload_write: 'the writing model to load', image: 'an image', video: 'a video clip', transcribe: 'captions', download: 'a model download' };

function request(op, params, onEvent = () => {}) {
  if (!status().installed) return Promise.reject(new Error('Local AI is not installed yet. Open AI setup and click "Install local AI".'));
  const w = startWorker();
  const id = ++seq;
  const ahead = [...pending.values()].filter(p => p.w === w).map(p => p.label);
  if (ahead.length) onEvent({ stage: `Waiting for ${ahead[0]}${ahead[0].endsWith('load') ? '' : ' to finish'}` });
  else if (!w.ready) onEvent({ stage: 'Starting local AI (loading PyTorch)', pct: 0.02 });
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onEvent, w, label: OP_LABELS[op] || op });
    const hf = (settings.get().keys || {}).huggingface;
    w.stdin.write(JSON.stringify({ id, op, params: hf ? { ...params, hf_token: hf } : params }) + '\n');
  });
}
// Start the worker in the background at launch so PyTorch is already imported
// when the first AI task comes in.
// Before Dec 2026 models went to the Hugging Face cache (models/hub), which needs symlinks on
// Windows. Models now live in plain folders, so that old cache is unused. Only removed when the
// person clicks the button in AI setup.
function legacyCache() { const d = path.join(P.models, 'hub'); return { dir: d, gb: fs.existsSync(d) ? dirSize(d) / 1e9 : 0 }; }
function removeLegacyCache() { fs.rmSync(legacyCache().dir, { recursive: true, force: true }); }
function warm() {
  if (!status().installed) return;
  try { startWorker(); } catch { /* shown on first use */ }
}
// ---------- song links (reference audio from a YouTube or Spotify link) ----------
// Spotify streams are encrypted, so a Spotify link is turned into "song + artist" and found on YouTube.
async function spotifyQuery(url) {
  const html = await (await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
  const meta = k => { const m = html.match(new RegExp(`<meta[^>]+property="${k}"[^>]+content="([^"]*)"`)) || html.match(new RegExp(`<meta[^>]+content="([^"]*)"[^>]+property="${k}"`)); return m ? m[1] : ''; };
  const title = meta('og:title'), desc = meta('og:description');
  // og:description looks like "Artist · Album · Song · 2020"
  const artist = desc.split('·')[0].trim();
  if (!title) throw new Error('Could not read the song name from that Spotify link.');
  return `${title} ${artist}`.replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').trim();
}

async function ensurePyPackage(mod, spec, progress) {
  try { await exec(P.python, ['-c', `import ${mod}`], { cwd: root() }); return; } catch { /* install it */ }
  if (progress) progress({ stage: `Adding ${spec} (one time)`, pct: null });
  await exec(P.uv, ['pip', 'install', '--python', P.python, '--break-system-packages', spec], { cwd: root() });
}

// Stable Audio 3 (music) runs in the worker through stable-audio-tools. Its own pins would
// downgrade libraries ACE-Step needs, so install it and its few extra pure-Python deps
// without dependency resolution; everything else it uses is already in the runtime.
async function ensureStableAudio(progress) {
  try { await exec(P.python, ['-c', 'import stable_audio_tools, alias_free_torch, einops_exts, torchsde, nnAudio'], { cwd: root() }); return; } catch { /* install */ }
  if (progress) progress({ stage: 'Adding Stable Audio 3 support (one time)', pct: null });
  await exec(P.uv, ['pip', 'install', '--python', P.python, '--break-system-packages', '--no-deps',
    'stable-audio-tools==0.0.20', 'alias-free-torch==0.0.6', 'einops-exts==0.0.4', 'torchsde==0.2.6', 'trampoline==0.1.2', 'nnAudio==0.3.4'], { cwd: root() });
}

// YouTube needs a JavaScript runtime: use Node if it's installed, else Electron's built-in Node.
function jsRuntime() {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8' });
  const node = r.status === 0 && r.stdout.split(/\r?\n/)[0].trim();
  if (node) return { arg: `node:${node}`, env: {} };
  return { arg: `node:${process.execPath}`, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

async function fetchSongAudio(url, outDir, ffmpegPath, progress) {
  if (!status().installed) throw new Error('Local AI is not installed yet. Open AI setup and click "Install local AI".');
  await ensurePyPackage('yt_dlp', 'yt-dlp[default]', progress);
  let target = url.trim();
  if (/open\.spotify\.com\/(intl-[a-z]+\/)?track\//i.test(target)) {
    if (progress) progress({ stage: 'Looking up the Spotify song', pct: null });
    target = 'ytsearch1:' + (await spotifyQuery(target)) + ' audio';
  }
  fs.mkdirSync(outDir, { recursive: true });
  const js = jsRuntime();
  const out = await exec(P.python, ['-m', 'yt_dlp', '--no-playlist', '-x', '--audio-format', 'mp3', '--audio-quality', '2',
    '--ffmpeg-location', ffmpegPath, '--js-runtimes', js.arg, '--restrict-filenames', '--newline',
    '-o', path.join(outDir, '%(title).80s.%(ext)s'), '--print', 'after_move:filepath', target], {
    cwd: root(), extraEnv: js.env,
    onLine: l => {
      const m = l.match(/\[download\]\s+([\d.]+)%/);
      if (m && progress) progress({ stage: 'Getting the song', pct: +m[1] / 100 });
    }
  });
  const file = out.split(/\r?\n/).map(l => l.trim()).reverse().find(l => /\.(mp3|m4a|opus|webm|wav)$/i.test(l) && fs.existsSync(l));
  if (!file) throw new Error('The song could not be downloaded from that link.');
  return file;
}

// Free the GPU for the music engine: drop whatever model the worker holds (without starting it).
async function unloadWorker() {
  if (!worker || worker.exitCode !== null) return;
  await Promise.race([request('unload', {}).catch(() => {}), new Promise(r => setTimeout(r, 30000))]);
}
function cancelWorker() { if (worker) { try { worker.kill(); } catch { /* gone */ } } }

function shutdown() { stopMusic(); cancelWorker(); }

module.exports = { P, status, install, warm, unloadWorker, fetchSongAudio, ensureStableAudio, legacyCache, removeLegacyCache, hasModel, downloadMusicModel, musicServer, stopMusic, request, cancelWorker, shutdown, hfDir, dirSize };
