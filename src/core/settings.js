// App-wide settings (API keys, tool paths, footage roots). Stored in the user's
// app-data folder, never inside a project, so keys don't end up in a repo or a share.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  footageRoots: process.platform === 'win32' ? ['D:\\Footage', 'E:\\Footage'] : [],
  projectsRoot: '',
  ffmpegPath: '',        // empty = bundled ffmpeg-static
  ffprobePath: '',       // empty = bundled ffprobe-static
  claudePath: 'claude',  // Claude Code CLI; uses your Claude subscription login
  pythonPath: process.platform === 'win32' ? 'python' : 'python3', // for local Whisper transcription
  whisperModel: 'small',
  fontPath: '',          // empty = auto (Segoe UI Bold on Windows, DejaVu on Linux)
  setupDone: false,
  // Local-first AI. Each task picks a backend ('local' or a cloud id) and a model.
  // Filled in by the first-run setup from your GPU; change any time in Setup.
  ai: {
    write: { backend: 'local', model: 'qwen3:14b' },
    transcribe: { backend: 'local', model: 'small' },
    music: { backend: 'local', model: 'ace-step' },
    image: { backend: 'local', model: 'flux-schnell' },
    video: { backend: 'local', model: 'wan2.2-ti2v-5b', fps: 24 }
  },
  ollamaUrl: 'http://127.0.0.1:11434',
  comfyUrl: 'http://127.0.0.1:8188', // can point at another PC on your network
  keys: { replicate: '', elevenlabs: '', luma: '' },
  cloudModels: {
    replicateImage: 'black-forest-labs/flux-schnell',
    replicateVideo: 'wan-video/wan-2.2-t2v-fast',
    elevenlabsMusic: 'music_v1',
    lumaVideo: 'ray-2'
  }
};

let file = null;
let dir = null;
let cache = null;

function init(d) {
  file = path.join(d, 'settings.json');
  dir = d;
  cache = null;
}

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(base[k] || {}, v) : v;
  }
  return out;
}

function get() {
  if (cache) return cache;
  let saved = {};
  try { if (file && fs.existsSync(file)) saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* bad file: fall back to defaults */ }
  cache = deepMerge(DEFAULTS, saved);
  return cache;
}

function set(patch) {
  cache = deepMerge(get(), patch);
  if (file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache, null, 2));
  }
  return cache;
}

function workflowFile(task) { return path.join(dir || '.', 'workflows', task + '.json'); }

module.exports = { init, get, set, DEFAULTS, workflowFile, get dir() { return dir; } };
