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
//   lut         optional path to a .cube file, applied first (e.g. a camera log LUT)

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

const clamp = (v, a, b) => Math.max(a, Math.min(b, +v || 0));
const r3 = v => Math.round(v * 1000) / 1000;

function normalize(g) {
  const out = {};
  for (const k of KEYS) out[k] = clamp(g && g[k], k === 'vignette' ? 0 : -100, 100);
  if (g && g.lut) out.lut = String(g.lut);
  return out;
}

function isIdentity(g) { g = normalize(g); return !g.lut && KEYS.every(k => !g[k]); }

// lutName: the .cube file's name inside the ffmpeg working folder (ffmpeg runs with cwd
// set there so the filter string never has to escape a Windows path).
function filter(g, { lutName } = {}) {
  g = normalize(g);
  const f = [];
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

module.exports = { KEYS, PRESETS, normalize, filter, isIdentity };
