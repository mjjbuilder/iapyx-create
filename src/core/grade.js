// Color grade: a handful of sliders plus presets, turned into one ffmpeg filter chain.
// Every value is "0 = no change", so an empty grade is a no-op.
//
//   exposure    -100..100   overall brightness (gamma, keeps blacks and whites put)
//   contrast    -100..100
//   saturation  -100..100   -100 = black and white
//   warmth      -100..100   + = warmer (orange), - = cooler (blue)
//   tint        -100..100   + = magenta, - = green
//   shadows     -100..100   lift (+) or crush (-) the darks
//   highlights  -100..100   brighten (+) or pull back (-) the brights
//   vignette    0..100
//   lut         optional path to a .cube file (e.g. a creative LUT)
//   log         the camera's log profile, converted to Rec.709 first: 'slog3-cine' (Sony
//               S-Log3 / S-Gamut3.Cine) or 'slog3' (S-Log3 / S-Gamut3). '' = not log.
//   stops       exposure in stops, applied in the camera's linear light (log only)

const KEYS = ['exposure', 'contrast', 'saturation', 'warmth', 'tint', 'shadows', 'highlights', 'vignette'];

const PRESETS = {
  Natural: {},
  Warm: { warmth: 35, saturation: 8, contrast: 5 },
  Cool: { warmth: -30, saturation: -5, contrast: 6 },
  Punchy: { contrast: 18, saturation: 22, shadows: -12, highlights: 6 },
  Film: { contrast: 10, saturation: -15, warmth: 15, shadows: 22, highlights: -15 },
  Moody: { exposure: -12, contrast: 16, saturation: -22, warmth: -10, shadows: -10, vignette: 40 },
  Bright: { exposure: 15, contrast: 4, saturation: 6, shadows: 10 },
  'Black & white': { saturation: -100, contrast: 16, shadows: -6 }
};

const LOGS = { 'slog3-cine': 'Sony S-Log3 / S-Gamut3.Cine', slog3: 'Sony S-Log3 / S-Gamut3' };

const clamp = (v, a, b) => Math.max(a, Math.min(b, +v || 0));
const r3 = v => Math.round(v * 1000) / 1000;

function normalize(g) {
  const out = {};
  for (const k of KEYS) out[k] = clamp(g && g[k], k === 'vignette' ? 0 : -100, 100);
  if (g && g.lut) out.lut = String(g.lut);
  if (g && LOGS[g.log]) { out.log = g.log; out.stops = Math.round(clamp(g.stops, -4, 4) * 100) / 100; if (g.full) out.full = true; }
  return out;
}

// ---- camera log to Rec.709, with a gentle film look ----
// Linear light from S-Log3 (10-bit code values). ffmpeg hands the filter RGB 0..1: from
// limited-range video that is code 64..940; from full-range files (Sony XAVC S is flagged
// full range) it is code 0..1023.
function slog3ToLinear(v, full) {
  const code = full ? v * 1023 : 64 + v * 876;
  return code >= 171.2102946929 ? Math.pow(10, (code - 420) / 261.5) * 0.19 - 0.01 : (code - 95) * 0.01125 / (171.2102946929 - 95);
}
// camera gamut to Rec.709 primaries (linear, same white point)
const GAMUT = {
  'slog3-cine': [[1.6269474, -0.5401385, -0.0868089], [-0.1785155, 1.4179409, -0.2394254], [-0.0444361, -0.19592, 1.2403561]],
  slog3: [[1.8779151, -0.7941688, -0.0837464], [-0.176807, 1.3509996, -0.1741926], [-0.0262011, -0.1484223, 1.1746234]]
};
// filmic tone curve (fitted ACES-style): normal Rec.709 contrast in the mids, highlights
// roll off instead of clipping, blacks lifted a touch for a soft cinematic look
function tone(x) { x = Math.max(0, x * 0.6); const y = x * (2.51 * x + 0.03) / (x * (2.43 * x + 0.59) + 0.14); return 0.02 + 0.97 * Math.pow(Math.min(1, y), 1 / 2.4); }

function logPixel(log, stops, r, g, b, full) {
  const k = Math.pow(2, stops || 0);
  const lin = [r, g, b].map(v => Math.max(-0.01, slog3ToLinear(v, full)) * k);
  const M = GAMUT[log];
  let c = M.map(row => row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]);
  // a little less saturation than a straight conversion (cinematic, kinder to skin)
  const Y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  c = c.map(v => Y + (v - Y) * 0.9);
  return c.map(tone);
}

function logCube(g, size = 33) {
  g = normalize(g);
  if (!g.log) return null;
  const lines = [`TITLE "Iapyx ${LOGS[g.log]} to Rec.709"`, `LUT_3D_SIZE ${size}`, 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1'];
  for (let b = 0; b < size; b++) for (let gg = 0; gg < size; gg++) for (let r = 0; r < size; r++) {
    const o = logPixel(g.log, g.stops, r / (size - 1), gg / (size - 1), b / (size - 1), g.full);
    lines.push(o.map(v => Math.max(0, Math.min(1, v)).toFixed(5)).join(' '));
  }
  return lines.join('\n') + '\n';
}

// Write the log conversion LUT into an ffmpeg working folder; returns its file name.
function ensureLog(g, dir) {
  const text = logCube(g);
  if (!text) return null;
  const name = 'log-' + require('crypto').createHash('sha1').update(text).digest('hex').slice(0, 12) + '.cube';
  const file = require('path').join(dir, name);
  if (!require('fs').existsSync(file)) require('fs').writeFileSync(file, text);
  return name;
}

function isIdentity(g) { g = normalize(g); return !g.lut && !g.log && KEYS.every(k => !g[k]); }

// lutName: the .cube file's name inside the ffmpeg working folder (ffmpeg runs with cwd
// set there so the filter string never has to escape a Windows path).
function filter(g, { lutName, logName } = {}) {
  g = normalize(g);
  const f = [];
  if (g.log && logName) f.push(`lut3d=file=${logName}:interp=tetrahedral`);
  if (g.lut && lutName) f.push(`lut3d=file=${lutName}`);
  if (g.warmth) f.push(`colortemperature=temperature=${Math.round(6500 - g.warmth * 30)}:mix=1:pl=1`);
  if (g.tint) { const t = r3(g.tint / 400); f.push(`colorbalance=rm=${r3(t / 2)}:gm=${-t}:bm=${r3(t / 2)}`); }
  if (g.shadows || g.highlights) {
    const s = r3(0.25 + g.shadows / 1000), h = r3(0.75 + g.highlights / 1000);
    const b = r3(Math.max(0, g.shadows / 2000));
    f.push(`curves=m='0/${b} 0.25/${s} 0.75/${h} 1/1'`);
  }
  if (g.exposure || g.contrast || g.saturation) {
    const gamma = r3(Math.pow(2, g.exposure / 100));
    const contrast = r3(1 + g.contrast / 200);
    const sat = r3(Math.max(0, 1 + g.saturation / 100));
    f.push(`eq=gamma=${gamma}:contrast=${contrast}:saturation=${sat}`);
  }
  if (g.vignette) f.push(`vignette=angle=${r3(Math.PI / (6 - g.vignette / 40))}`);
  return f.join(',');
}

module.exports = { KEYS, PRESETS, LOGS, normalize, filter, isIdentity, logCube, ensureLog, logPixel };
