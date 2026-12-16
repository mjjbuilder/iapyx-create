// App-wide settings (API keys, tool paths, footage roots). Stored in the user's
// app-data folder, never inside a project, so keys don't end up in a repo or a share.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  footageRoots: process.platform === 'win32' ? ['D:\\Footage', 'E:\\Footage'] : [],
  projectsRoot: '',
  ffmpegPath: '',        // empty = bundled ffmpeg-static
  ffprobePath: '',       // empty = bundled ffprobe-static
  claudePath: 'claude',  // Claude Code CLI (optional assistant, uses your Claude subscription)
  setupDone: false,
  // Local-first AI. Each task picks a backend ('local' or a cloud id) and a model.
  // Filled in from your GPU on first run; change any time in AI setup.
  ai: {
    write: { backend: 'local', model: 'Qwen/Qwen3-4B' },
    transcribe: { backend: 'local', model: 'large-v3' },
    music: { backend: 'local', model: 'acestep-v15-turbo', planner: true },
    image: { backend: 'local', model: 'Tongyi-MAI/Z-Image-Turbo' },
    video: { backend: 'local', model: 'Wan-AI/Wan2.2-TI2V-5B-Diffusers', fps: 24, steps: 40 }
  },
  keys: { replicate: '', elevenlabs: '', luma: '', huggingface: '' },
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

module.exports = { init, get, set, DEFAULTS, get dir() { return dir; } };
