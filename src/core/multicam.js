// Two cameras: the main one (with the good audio, facing you) and a side angle.
//
//   cameras   which camera each group of clips came from. Clips are grouped by their
//             camera subfolder (or, in one folder, by filename prefix like C0001 / DSC).
//             The group with the loudest voice is the main camera; you can swap it.
//   sync      each main clip learns where the side camera was at the same moment, by
//             matching the two cameras' sound (both hear you, even if the side camera's
//             mic is poor). Stored on the main clip as clip.alt = [{clip, offset, from, to}]
//             where side time = main time + offset, valid for main time from..to.
//   angles    picture switches to the side angle at cuts, so jumps between takes (and
//             some pause cuts) are hidden. Sound always comes from the main camera.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const media = require('./media');

const RATE = 100;          // envelope samples per second (10 ms steps)
const SR = 8000;           // decode rate for sync

function groupOf(clip) {
  const parts = String(clip.name || path.basename(clip.src)).split(/[\\/]/);
  if (parts.length > 1) return parts.slice(0, -1).join('/');
  const m = parts[0].match(/^([A-Za-z_\-]+)/);
  return m ? m[1].toUpperCase() : '(files)';
}

async function meanVolume(file) {
  try {
    const { err } = await media.ffmpeg(['-t', '90', '-i', file, '-vn', '-af', 'volumedetect', '-f', 'null', '-']);
    const m = err.match(/mean_volume:\s*(-?[\d.]+) dB/);
    return m ? +m[1] : -99;
  } catch { return -99; }
}

// Decide which camera each clip came from.
//  1. Clips in different subfolders (or with different filename prefixes) are different
//     cameras; the group with the loudest voice is the main one.
//  2. All in one folder: clips that recorded the same moment (their sound lines up) are
//     the same take from two cameras; the louder one is main, the quieter the other angle.
//  3. Anything you set by hand (p.clipCamera, per clip) wins.
async function detectCameras(p, dir = null, { onProgress = () => {} } = {}) {
  const groups = {};
  for (const c of p.clips) (groups[groupOf(c)] = groups[groupOf(c)] || []).push(c);
  const keys = Object.keys(groups);
  p.cameras = Object.fromEntries(Object.entries(p.cameras || {}).filter(([k]) => keys.includes(k)));
  const loud = new Map();
  const vol = async c => { if (!loud.has(c.id)) loud.set(c.id, c.hasAudio ? await meanVolume(c.src) : -99); return loud.get(c.id); };
  if (keys.length < 2) { p.cameras = keys.length ? { [keys[0]]: 'main' } : {}; }
  else if (keys.some(k => !p.cameras[k]) || !keys.some(k => p.cameras[k] === 'main')) {
    const lv = {};
    for (const k of keys) { const c = groups[k].find(x => x.hasAudio); lv[k] = c ? await vol(c) : -99; }
    const main = keys.find(k => p.cameras[k] === 'main') || keys.sort((a, b) => lv[b] - lv[a])[0];
    for (const k of keys) p.cameras[k] = k === main ? 'main' : 'side';
  }
  for (const c of p.clips) c.camera = p.cameras[groupOf(c)] || 'main';
  // one folder holding both cameras: pair up clips whose sound lines up
  if (keys.length === 1 && dir && p.clips.length >= 2 && p.clips.length <= 40) {
    const withAudio = p.clips.filter(c => c.hasAudio);
    const env = new Map();
    for (const [i, c] of withAudio.entries()) {
      onProgress({ stage: `Checking which clips are the same moment from two cameras (${i + 1}/${withAudio.length})`, pct: i / withAudio.length });
      env.set(c.id, await envelopeCached(dir, c));
    }
    const side = new Set();
    for (let i = 0; i < withAudio.length; i++) for (let j = i + 1; j < withAudio.length; j++) {
      const a = withAudio[i], b = withAudio[j];
      if (side.has(a.id) || side.has(b.id)) continue;
      const r = correlate(env.get(a.id), env.get(b.id));
      if (!((r.score >= 5 && r.ratio >= 1.3) || r.score >= 9)) continue;
      // overlap must be real: at least 20 s or half the shorter clip
      const off = r.lag / RATE, ov = Math.min(a.duration, b.duration - off) - Math.max(0, -off);
      if (ov < Math.min(20, Math.min(a.duration, b.duration) / 2)) continue;
      const [va, vb] = [await vol(a), await vol(b)];
      side.add(va >= vb ? b.id : a.id);
    }
    for (const c of p.clips) c.camera = side.has(c.id) ? 'side' : 'main';
  }
  for (const c of p.clips) { const set = (p.clipCamera || {})[c.id]; if (set === 'main' || set === 'side') c.camera = set; }
  return p.cameras;
}

const isMain = c => c.camera !== 'side';
const mainClips = p => p.clips.filter(isMain);
const sideClips = p => p.clips.filter(c => c.camera === 'side');

// ---- sound envelope: how loudness changes, 100 times a second ----
async function envelope(file) {
  const { out } = await media.run(media.ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(SR), '-f', 's16le', '-'], { binary: true });
  const x = new Int16Array(out.buffer, out.byteOffset, Math.floor(out.length / 2));
  const hop = SR / RATE, n = Math.floor(x.length / hop);
  const e = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) s += x[j] * x[j];
    e[i] = Math.log(Math.sqrt(s / hop) + 30);
  }
  // keep the changes (syllables), not the overall level: minus a 0.5 s moving average
  const w = 25, pre = new Float64Array(n + 1), d = new Float64Array(n);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + e[i];
  for (let i = 0; i < n; i++) { const lo = Math.max(0, i - w), hi = Math.min(n, i + w + 1); d[i] = e[i] - (pre[hi] - pre[lo]) / (hi - lo); }
  return Array.from(d, v => Math.round(v * 1000) / 1000);
}
async function envelopeCached(dir, clip) {
  const key = crypto.createHash('sha1').update(clip.src + clip.size + 'env1').digest('hex').slice(0, 16);
  const f = path.join(dir, '.iapyx', 'sync', key + '.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* not yet */ }
  const e = await envelope(clip.src);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(e));
  return e;
}

// ---- cross-correlation with an FFT ----
function fft(re, im, inv) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = 2 * Math.PI / len * (inv ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const ar = re[i + j], ai = im[i + j];
        const br = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci, bi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr;
        re[i + j] = ar + br; im[i + j] = ai + bi; re[i + j + len / 2] = ar - br; im[i + j + len / 2] = ai - bi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

// Best lag (in envelope steps) so that b[k] matches a[k - lag]: side time = main time + lag.
// score: how far the peak stands above the rest; ratio: how far above the runner-up.
function correlate(a, b) {
  let n = 1;
  while (n < a.length + b.length) n <<= 1;
  const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n);
  a.forEach((v, i) => { ar[i] = v; }); b.forEach((v, i) => { br[i] = v; });
  fft(ar, ai, false); fft(br, bi, false);
  // B * conj(A)
  for (let i = 0; i < n; i++) { const r = br[i] * ar[i] + bi[i] * ai[i], im = bi[i] * ar[i] - br[i] * ai[i]; br[i] = r; bi[i] = im; }
  fft(br, bi, true);
  // lag L at index L (L >= 0) or n + L (L < 0); require at least 5 s of overlap
  const minOverlap = 5 * RATE;
  const vals = [];
  let best = -Infinity, bestLag = 0, sum = 0, sum2 = 0;
  for (let L = -(a.length - minOverlap); L <= b.length - minOverlap; L++) {
    const v = br[L >= 0 ? L : n + L];
    const ov = Math.min(a.length, b.length - L) - Math.max(0, -L);
    const nv = v / Math.sqrt(Math.max(ov, minOverlap));
    vals.push([L, nv]); sum += nv; sum2 += nv * nv;
    if (nv > best) { best = nv; bestLag = L; }
  }
  if (!vals.length) return { lag: 0, score: 0, ratio: 0 };
  const mean = sum / vals.length, sd = Math.sqrt(Math.max(1e-12, sum2 / vals.length - mean * mean));
  // the runner-up more than 0.5 s away: a real match stands well clear of it
  let second = -Infinity;
  for (const [L, v] of vals) if (Math.abs(L - bestLag) > RATE / 2 && v > second) second = v;
  const score = (best - mean) / sd, ratio = second > mean ? (best - mean) / (second - mean) : 9;
  return { lag: bestLag, score: +score.toFixed(2), ratio: +ratio.toFixed(2) };
}

// Line up every main clip with the side clips that saw the same moments.
async function sync(dir, p, { onProgress = () => {}, isCancelled = () => false } = {}) {
  const mains = mainClips(p), sides = sideClips(p);
  for (const c of mains) delete c.alt;
  if (!sides.length) return { synced: 0, mains: mains.length };
  const env = new Map();
  const all = [...mains.filter(c => c.hasAudio), ...sides.filter(c => c.hasAudio)];
  for (const [i, c] of all.entries()) {
    if (isCancelled()) throw new Error('Cancelled');
    onProgress({ stage: `Listening to ${path.basename(c.src)} to line up the cameras (${i + 1}/${all.length})`, pct: i / all.length });
    env.set(c.id, await envelopeCached(dir, c));
  }
  let synced = 0;
  for (const a of mains) {
    const alts = [];
    if (env.has(a.id)) {
      for (const b of sides) {
        if (!env.has(b.id)) continue;
        const r = correlate(env.get(a.id), env.get(b.id));
        if (!(r.score >= 5 && r.ratio >= 1.3) && r.score < 9) continue;
        const offset = r.lag / RATE;
        const from = Math.max(0, -offset), to = Math.min(a.duration, b.duration - offset);
        if (to - from > 2) alts.push({ clip: b.id, offset: +offset.toFixed(3), from: +from.toFixed(2), to: +to.toFixed(2), score: +r.score.toFixed(1), by: 'sound' });
      }
    }
    // a side camera with no sound: fall back to the recording times in the files
    if (!alts.length && a.created) {
      for (const b of sides.filter(x => !x.hasAudio && x.created)) {
        const offset = (Date.parse(a.created) - Date.parse(b.created)) / 1000;
        const from = Math.max(0, -offset), to = Math.min(a.duration, b.duration - offset);
        if (Number.isFinite(offset) && to - from > 2) alts.push({ clip: b.id, offset: +offset.toFixed(3), from: +from.toFixed(2), to: +to.toFixed(2), score: 0, by: 'time' });
      }
    }
    // best matches first; drop ones that overlap a better one
    alts.sort((x, y) => y.score - x.score);
    const keep = [];
    for (const x of alts) if (!keep.some(k => x.from < k.to && x.to > k.from)) keep.push(x);
    if (keep.length) { a.alt = keep.sort((x, y) => x.from - y.from); synced++; }
  }
  return { synced, mains: mains.length };
}

// The side-camera source for main clip time a..b, or null if it didn't cover all of it.
function sideFor(p, clipId, a, b) {
  const c = p.clips.find(x => x.id === clipId);
  const alt = c && (c.alt || []).find(x => a >= x.from - 0.01 && b <= x.to + 0.01);
  if (!alt) return null;
  const side = p.clips.find(x => x.id === alt.clip);
  return side ? { clip: side, offset: alt.offset } : null;
}

// Choose the camera for each segment. A cut between takes (segments from different
// take groups) switches camera; a pause cut inside a take goes back to the main
// camera once the side angle has been up for a few seconds. Without take info
// (only pauses were cut) every cut is a jump, so the camera switches at each one.
function autoAngles(p, { maxSide = 6 } = {}) {
  let cur = 'main', sinceSwitch = 0, prev = null;
  for (const s of p.segments) {
    // without take info (pauses cut, no clean-up) every cut is a jump, so every cut switches
    const takeChange = prev && (s.take != null && prev.take != null ? s.take !== prev.take : true);
    let want = cur;
    if (prev) {
      if (takeChange) want = cur === 'main' ? 'side' : 'main';
      else if (cur === 'side' && sinceSwitch >= maxSide) want = 'main';
    }
    if (want === 'side' && !sideFor(p, s.clip, s.in, s.out)) want = 'main';
    if (want !== cur) { cur = want; sinceSwitch = 0; }
    if (cur === 'side') s.angle = 'side'; else delete s.angle;
    sinceSwitch += s.out - s.in;
    prev = s;
  }
  return p;
}

module.exports = { groupOf, detectCameras, isMain, mainClips, sideClips, envelope, correlate, sync, sideFor, autoAngles, RATE };
