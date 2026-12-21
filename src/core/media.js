// Thin wrappers around ffmpeg/ffprobe. Footage is only ever READ here; every
// output (thumbnails, proxies, renders) goes into the project folder.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const settings = require('./settings');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.m4v', '.avi', '.webm', '.mts', '.m2ts', '.mxf']);
const AUDIO_EXT = new Set(['.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.bmp', '.tif', '.tiff']);

function unpacked(p) { return p ? p.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep) : p; }

function ffmpegPath() {
  const s = settings.get().ffmpegPath;
  if (s) return s;
  try { return unpacked(require('ffmpeg-static')); } catch { return 'ffmpeg'; }
}
function ffprobePath() {
  const s = settings.get().ffprobePath;
  if (s) return s;
  try { return unpacked(require('ffprobe-static').path); } catch { return 'ffprobe'; }
}

function kindOf(file) {
  const e = path.extname(file).toLowerCase();
  if (VIDEO_EXT.has(e)) return 'video';
  if (AUDIO_EXT.has(e)) return 'audio';
  if (IMAGE_EXT.has(e)) return 'image';
  return null;
}

// Run a process, collect output. onStderr gets each chunk (used for progress).
// binary: stdout is returned as a Buffer (e.g. an image piped out of ffmpeg).
function run(bin, args, { cwd, onStderr, input, onSpawn, binary } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, windowsHide: true });
    if (onSpawn) onSpawn(p);
    let out = '', err = '';
    const chunks = [];
    p.stdout.on('data', d => { if (binary) chunks.push(d); else out += d; });
    p.stderr.on('data', d => { err += d; if (onStderr) onStderr(String(d)); });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolve({ out: binary ? Buffer.concat(chunks) : out, err }) : reject(new Error(`${path.basename(bin)} exited ${code}: ${err.slice(-1500)}`)));
    if (input) { p.stdin.write(input); }
    p.stdin.end();
  });
}

const ffmpeg = (args, opts) => run(ffmpegPath(), ['-hide_banner', '-nostdin', ...args], opts);

async function probe(file) {
  const { out } = await run(ffprobePath(), ['-v', 'error', '-show_entries',
    'format=duration:stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,color_range:stream_tags=rotate:format_tags=creation_time',
    '-of', 'json', file]);
  const j = JSON.parse(out || '{}');
  const v = (j.streams || []).find(s => s.codec_type === 'video');
  const a = (j.streams || []).find(s => s.codec_type === 'audio');
  const [n, d] = (v && v.r_frame_rate || '0/1').split('/').map(Number);
  return {
    duration: parseFloat(j.format && j.format.duration) || 0,
    width: v ? v.width : 0,
    height: v ? v.height : 0,
    fps: d ? Math.round((n / d) * 100) / 100 : 0,
    vcodec: v ? v.codec_name : null,
    hasAudio: !!a,
    fullRange: !!v && (/^yuvj/.test(v.pix_fmt || '') || v.color_range === 'pc'),
    created: (j.format && j.format.tags && j.format.tags.creation_time) || null
  };
}

async function thumbnail(file, out, at = 1) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const k = kindOf(file);
  const args = k === 'image'
    ? ['-y', '-i', file, '-vf', 'scale=320:-2', '-frames:v', '1', out]
    : ['-y', '-ss', String(at), '-i', file, '-vf', 'scale=320:-2', '-frames:v', '1', out];
  try { await ffmpeg(args); } catch {
    if (k !== 'image') await ffmpeg(['-y', '-i', file, '-vf', 'scale=320:-2', '-frames:v', '1', out]);
  }
  return out;
}

// Small H.264 proxy for smooth preview of heavy camera files (e.g. 4K HEVC).
async function proxy(file, out, onProgress) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const info = await probe(file);
  await ffmpeg(['-y', '-i', file, '-vf', 'scale=-2:540', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
    '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', out],
  { onStderr: s => progress(s, info.duration, onProgress) });
  return out;
}

function progress(chunk, total, cb) {
  if (!cb || !total) return;
  const m = /time=(\d+):(\d+):([\d.]+)/.exec(chunk);
  if (m) cb(Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / total));
}

// Returns speaking ranges [{start,end}] using ffmpeg silencedetect.
async function speechRanges(file, duration, { noiseDb = -35, minSilence = 0.6 } = {}) {
  const { err } = await ffmpeg(['-i', file, '-vn', '-af', `silencedetect=n=${noiseDb}dB:d=${minSilence}`, '-f', 'null', '-']);
  const starts = [...err.matchAll(/silence_start: ([\d.]+)/g)].map(m => +m[1]);
  const ends = [...err.matchAll(/silence_end: ([\d.]+)/g)].map(m => +m[1]);
  const out = [];
  let t = 0;
  starts.forEach((s, i) => {
    if (s - t > 0.3) out.push({ start: +t.toFixed(2), end: +s.toFixed(2) });
    t = ends[i] != null ? ends[i] : duration;
  });
  if (duration - t > 0.3) out.push({ start: +t.toFixed(2), end: +duration.toFixed(2) });
  return out;
}

function walk(dir, maxFiles = 20000) {
  const out = [];
  const stack = [dir];
  while (stack.length && out.length < maxFiles) {
    const d = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('._') || e.name === '$RECYCLE.BIN') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (kindOf(p)) out.push(p);
    }
  }
  return out.sort();
}

module.exports = { ffmpeg, probe, thumbnail, proxy, speechRanges, walk, kindOf, progress, ffmpegPath, ffprobePath, run };
