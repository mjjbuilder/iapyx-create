// Match the other camera's color to the main camera, automatically.
//
// Two cameras almost never match out of the box (different sensors, white balance,
// picture profiles, and the light on the subject changes through a shoot). The cameras
// are already lined up by sound, so we can grab the SAME moments from both and compare.
//
// For each stretch of the shoot (about a minute at a time, so changing daylight is
// followed) we grab a few frame pairs, build each camera's red/green/blue histogram and
// work out the curves that turn the side camera's histogram into the main camera's
// (histogram matching). Those curves are written as a small .cube LUT that is applied to
// the side camera BEFORE the main camera's look, so both angles end up with one grade.
//
//   p.sideMatch = { at, pairs: [{ main, side, from, to, file, before, after }] }
//     main/side   clip ids; from..to in main-clip time; file is relative to the project
//     before/after  average color difference of the sampled pairs (0..255), for the report
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const media = require('./media');
const multicam = require('./multicam');

const FW = 192, FH = 108;      // frames are compared small: color, not detail
const WINDOW = 75;             // seconds of shoot per matching curve
const SAMPLES = 6;             // frame pairs per window
const CUBE = 33;

async function frameRGB(file, t) {
  const { out } = await media.ffmpeg(['-ss', Math.max(0, t).toFixed(3), '-i', file, '-frames:v', '1',
    '-vf', `scale=${FW}:${FH}:flags=area,format=rgb24`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { binary: true });
  return out.length >= FW * FH * 3 ? out : null;
}

function addHist(h, buf) {
  for (let i = 0; i < FW * FH * 3; i += 3) { h[0][buf[i]]++; h[1][buf[i + 1]]++; h[2][buf[i + 2]]++; }
}

// curve that turns histogram `src` into histogram `ref` (one channel)
function matchCurve(src, ref) {
  const cdf = h => { const c = new Float64Array(256); let s = 0; const n = h.reduce((a, b) => a + b, 0) || 1; for (let i = 0; i < 256; i++) { s += h[i]; c[i] = s / n; } return c; };
  const cs = cdf(src), cr = cdf(ref);
  const m = new Float64Array(256);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    while (j < 255 && cr[j] < cs[i]) j++;
    // interpolate between ref bins for a smoother curve
    const lo = j > 0 ? cr[j - 1] : 0, hi = cr[j];
    m[i] = j > 0 && hi > lo ? (j - 1) + (cs[i] - lo) / (hi - lo) : j;
  }
  // levels nobody has (empty ends of the histogram) follow the slope of their neighbors
  let first = 0, last = 255;
  while (first < 255 && src[first] === 0) first++;
  while (last > 0 && src[last] === 0) last--;
  for (let i = 0; i < first; i++) m[i] = Math.max(0, m[first] - (first - i));
  for (let i = last + 1; i < 256; i++) m[i] = Math.min(255, m[last] + (i - last));
  // smooth, keep it rising, and never stretch or squash a range too hard (avoids banding)
  const s = new Float64Array(256);
  for (let i = 0; i < 256; i++) { let a = 0, n = 0; for (let k = -6; k <= 6; k++) { const x = i + k; if (x >= 0 && x < 256) { a += m[x]; n++; } } s[i] = a / n; }
  const out = new Float64Array(256);
  out[0] = Math.max(0, Math.min(64, s[0]));
  for (let i = 1; i < 256; i++) out[i] = Math.min(255, Math.max(out[i - 1] + 0.4, Math.min(out[i - 1] + 2.5, s[i])));
  return out;
}

function cube(curves) {
  const lines = ['TITLE "Iapyx side camera match"', `LUT_3D_SIZE ${CUBE}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  const at = (c, v) => { const x = v * 255, i = Math.min(254, Math.floor(x)), f = x - i; return (c[i] * (1 - f) + c[i + 1] * f) / 255; };
  for (let b = 0; b < CUBE; b++) for (let g = 0; g < CUBE; g++) for (let r = 0; r < CUBE; r++) {
    const v = [r, g, b].map(x => x / (CUBE - 1));
    lines.push(`${at(curves[0], v[0]).toFixed(5)} ${at(curves[1], v[1]).toFixed(5)} ${at(curves[2], v[2]).toFixed(5)}`);
  }
  return lines.join('\n') + '\n';
}

const meanRGB = h => h.map(ch => { let s = 0, n = 0; for (let i = 0; i < 256; i++) { s += i * ch[i]; n += ch[i]; } return n ? s / n : 0; });
const applied = (h, curves) => h.map((ch, k) => { const o = new Array(256).fill(0); for (let i = 0; i < 256; i++) o[Math.round(curves[k][i])] += ch[i]; return o; });
const diff = (a, b) => { const x = meanRGB(a), y = meanRGB(b); return Math.sqrt(x.reduce((s, v, i) => s + (v - y[i]) ** 2, 0) / 3); };

// Work out the matching curves for every stretch where the other camera recorded.
async function matchSide(dir, p, { onProgress = () => {}, isCancelled = () => false } = {}) {
  const jobs = [];
  for (const c of multicam.mainClips(p)) for (const a of c.alt || []) {
    const side = p.clips.find(x => x.id === a.clip);
    if (!side) continue;
    const from = Math.max(a.from, 0), to = Math.min(a.to, c.duration || a.to);
    if (to - from < 2) continue;
    const n = Math.max(1, Math.round((to - from) / WINDOW));
    for (let k = 0; k < n; k++) jobs.push({ main: c, side, offset: a.offset, from: from + (to - from) * k / n, to: from + (to - from) * (k + 1) / n });
  }
  if (!jobs.length) throw new Error('The other camera isn\'t lined up with the main camera yet. Press "Find the other angle" first.');
  const outDir = path.join(dir, '.iapyx', 'match');
  fs.mkdirSync(outDir, { recursive: true });
  const pairs = [];
  for (const [ji, j] of jobs.entries()) {
    if (isCancelled()) throw new Error('Cancelled');
    onProgress({ stage: `Matching the other camera: part ${ji + 1} of ${jobs.length}`, pct: ji / jobs.length });
    const hm = [0, 1, 2].map(() => new Array(256).fill(0)), hs = [0, 1, 2].map(() => new Array(256).fill(0));
    let got = 0;
    for (let k = 0; k < SAMPLES; k++) {
      const t = j.from + (j.to - j.from) * (k + 0.5) / SAMPLES;
      const st = t + j.offset;
      if (st < 0 || st > (j.side.duration || 1e9)) continue;
      const [fm, fs_] = await Promise.all([frameRGB(j.main.src, t), frameRGB(j.side.src, st)]);
      if (!fm || !fs_) continue;
      addHist(hm, fm); addHist(hs, fs_); got++;
    }
    if (!got) continue;
    const curves = [0, 1, 2].map(k => matchCurve(hs[k], hm[k]));
    const name = crypto.createHash('sha1').update(`${j.main.id}|${j.side.id}|${j.from}|${curves.map(c => Array.from(c, v => v.toFixed(1)).join(',')).join('|')}`).digest('hex').slice(0, 12) + '.cube';
    fs.writeFileSync(path.join(outDir, name), cube(curves));
    pairs.push({ main: j.main.id, side: j.side.id, from: +j.from.toFixed(3), to: +j.to.toFixed(3), file: path.join('.iapyx', 'match', name),
      before: +diff(hs, hm).toFixed(1), after: +diff(applied(hs, curves), hm).toFixed(1) });
  }
  onProgress({ stage: 'Matched', pct: 1 });
  if (!pairs.length) throw new Error('Couldn\'t read frames from the cameras to match them.');
  return { at: new Date().toISOString(), pairs };
}

// The match curve for a piece of the edit on the other camera (main clip, main time).
function matchFor(dir, p, mainClipId, t) {
  const m = p.sideMatch;
  if (!m || m.off || !Array.isArray(m.pairs)) return null;
  const mine = m.pairs.filter(x => x.main === mainClipId);
  if (!mine.length) return null;
  const hit = mine.find(x => t >= x.from - 0.01 && t < x.to + 0.01) || mine.reduce((a, b) => Math.abs((a.from + a.to) / 2 - t) <= Math.abs((b.from + b.to) / 2 - t) ? a : b);
  const file = path.join(dir, hit.file);
  return fs.existsSync(file) ? file : null;
}

module.exports = { matchSide, matchFor, matchCurve, cube };
