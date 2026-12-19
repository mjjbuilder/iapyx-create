// App-wide settings (Claude API key, drives, tool paths). Stored in the user's
// app-data folder, never inside a project, so keys don't end up in a repo or a share.
const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  footageRoots: process.platform === 'win32' ? ['D:\\0 - Footage', 'E:\\0 - Footage'] : [],
  archiveRoot: process.platform === 'win32' ? 'E:\\' : '',   // archive drive: footage + _Master Backup
  masterRoot: process.platform === 'win32' ? 'D:\\' : '',    // master SSD where projects live
  projectsRoot: '',
  ffmpegPath: '',        // empty = bundled ffmpeg-static
  ffprobePath: '',       // empty = bundled ffprobe-static
  claude: { apiKey: '', model: 'claude-opus-5-5', indexModel: 'claude-opus-5-5' },
  elevenlabs: { apiKey: '' }   // speech-to-text, for word timing (b-roll matching)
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
  // The older version's default footage folders (D:\Footage, E:\Footage) don't exist on
  // Michael's drives; the real ones are "0 - Footage". Swap them if they're missing.
  if (Array.isArray(saved.footageRoots) && saved.footageRoots.join('|') === 'D:\\Footage|E:\\Footage' && !saved.footageRoots.some(r => fs.existsSync(r))) {
    cache.footageRoots = DEFAULTS.footageRoots;
  }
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
