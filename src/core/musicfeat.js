// "Listening" to a song on your PC, without AI: ffmpeg decodes it, and plain signal
// math measures how it moves over time. Claude can't hear audio, so these numbers are
// what it reads to pair the music with the video:
//   energy     loudness over time, 0-100, one value per second
//   bright     how much high end (cymbals, strings, air) vs. low end, 0-100 per second
//   bpm        estimated tempo (rough; null when there's no steady beat)
//   sections   the song cut where it changes: intro, quiet, build, peak, drop, outro,
//              with start/end and average energy
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const media = require('./media');

const SR = 11025, HOP = 512; // ~21.5 frames per second

async function decode(file, extra = []) {
  const { out } = await media.run(media.ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-i', file, ...extra,
    '-ac', '1', '-ar', String(SR), '-f', 's16le', '-'], { binary: true });
  return new Int16Array(out.buffer, out.byteOffset, Math.floor(out.length / 2));
}

function rmsFrames(x) {
  const n = Math.floor(x.length / HOP), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = i * HOP, e = k + HOP; k < e; k++) s += x[k] * x[k];
    out[i] = Math.sqrt(s / HOP) / 32768;
  }
  return out;
}

const db = v => 20 * Math.log10(Math.max(v, 1e-5));

function perSecond(frames, fps) {
  const out = [];
  for (let t = 0; t * fps < frames.length; t++) {
    const a = Math.floor(t * fps), b = Math.min(frames.length, Math.floor((t + 1) * fps));
    let s = 0; for (let i = a; i < b; i++) s += frames[i] * frames[i];
    out.push(Math.sqrt(s / Math.max(1, b - a)));
  }
  return out;
}

// Tempo from the autocorrelation of onset strength (rises in loudness).
function tempo(frames, fps) {
  const on = new Float32Array(frames.length);
  for (let i = 1; i < frames.length; i++) on[i] = Math.max(0, db(frames[i]) - db(frames[i - 1]));
  const mean = on.reduce((a, b) => a + b, 0) / on.length;
  for (let i = 0; i < on.length; i++) on[i] -= mean;
  let best = 0, bestLag = 0, total = 0;
  const lo = Math.round(fps * 60 / 180), hi = Math.round(fps * 60 / 60);
  for (let lag = lo; lag <= hi; lag++) {
    let s = 0; for (let i = lag; i < on.length; i++) s += on[i] * on[i - lag];
    total += Math.abs(s);
    if (s > best) { best = s; bestLag = lag; }
  }
  if (!bestLag || best / (total / (hi - lo + 1)) < 2.2) return null; // no clear beat
  let bpm = 60 * fps / bestLag;
  while (bpm < 70) bpm *= 2;
  while (bpm > 170) bpm /= 2;
  return Math.round(bpm);
}

// Split where the smoothed energy changes a lot; label each part.
function sections(energy, duration) {
  const n = energy.length;
  if (n < 12) return [{ start: 0, end: +duration.toFixed(1), energy: Math.round(avg(energy)), label: 'whole' }];
  const W = 6, nov = [];
  for (let i = 0; i < n; i++) {
    const a = energy.slice(Math.max(0, i - W), i), b = energy.slice(i, Math.min(n, i + W));
    nov.push(a.length && b.length ? Math.abs(avg(b) - avg(a)) : 0);
  }
  const cuts = [0];
  const order = nov.map((v, i) => [v, i]).sort((x, y) => y[0] - x[0]);
  for (const [v, i] of order) {
    if (v < 8) break;
    if (cuts.every(c => Math.abs(c - i) >= 8) && i > 4 && i < n - 4) cuts.push(i);
    if (cuts.length > 12) break;
  }
  cuts.sort((x, y) => x - y); cuts.push(n);
  const out = [];
  for (let k = 0; k < cuts.length - 1; k++) {
    const seg = energy.slice(cuts[k], cuts[k + 1]);
    out.push({ start: cuts[k], end: Math.min(duration, cuts[k + 1]), energy: Math.round(avg(seg)), trend: Math.round(seg[seg.length - 1] - seg[0]) });
  }
  const peak = Math.max(...out.map(s => s.energy));
  out.forEach((s, i) => {
    const prev = out[i - 1], rel = s.energy / Math.max(1, peak);
    s.label = i === 0 && rel < 0.75 ? 'intro'
      : i === out.length - 1 && rel < 0.75 ? 'outro'
      : rel >= 0.9 ? 'peak'
      : s.trend > 12 ? 'build'
      : prev && prev.energy - s.energy > 15 ? 'drop'
      : rel < 0.6 ? 'quiet' : 'steady';
    s.start = +(+s.start).toFixed(1); s.end = +(+s.end).toFixed(1);
    delete s.trend;
  });
  return out;
}
const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

async function analyze(file) {
  const x = await decode(file);
  const hi = await decode(file, ['-af', 'highpass=f=2500']);
  const fps = SR / HOP;
  const fr = rmsFrames(x), frHi = rmsFrames(hi);
  const sec = perSecond(fr, fps), secHi = perSecond(frHi, fps);
  // energy on a fixed dB scale so songs compare with each other: -50 dBFS = 0, -8 dBFS = 100
  const energy = sec.map(v => Math.round(Math.max(0, Math.min(100, (db(v) + 50) / 42 * 100))));
  const bright = sec.map((v, i) => Math.round(Math.max(0, Math.min(100, 100 * secHi[i] / Math.max(v, 1e-5) * 2.5))));
  const duration = x.length / SR;
  return {
    duration: +duration.toFixed(1), bpm: tempo(fr, fps),
    loudness: Math.round(avg(energy)), dynamics: Math.round(Math.max(...energy) - Math.min(...energy.filter(e => e > 0).concat([0]))),
    brightness: Math.round(avg(bright)), sections: sections(energy, duration), energy, bright
  };
}

// Cached per file (by size + modified time) in the project's .iapyx folder.
async function analyzeCached(dir, file) {
  const st = fs.statSync(file);
  const key = crypto.createHash('sha1').update(path.resolve(file) + st.size + st.mtimeMs + 'v1').digest('hex').slice(0, 16);
  const f = path.join(dir, '.iapyx', 'music', key + '.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* not yet */ }
  const a = await analyze(file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(a));
  return a;
}

// Short text profile for Claude: the shape of the song, not every number.
function describe(name, a) {
  const curve = [];
  for (let t = 0; t < a.energy.length; t += 5) curve.push(Math.round(avg(a.energy.slice(t, t + 5))));
  return `"${name}": ${a.duration}s, ${a.bpm ? a.bpm + ' bpm' : 'no steady beat'}, average energy ${a.loudness}/100, dynamics ${a.dynamics}, brightness ${a.brightness}/100.
  Sections: ${a.sections.map(s => `${s.start}-${s.end}s ${s.label} (energy ${s.energy})`).join('; ')}.
  Energy every 5 s: ${curve.join(' ')}`;
}

module.exports = { analyze, analyzeCached, describe };
