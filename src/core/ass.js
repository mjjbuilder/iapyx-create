// Builds .ass subtitle files for all on-screen text (titles, lower thirds,
// subscribe button, captions, fundraiser card). libass ships in every common
// ffmpeg build, unlike drawtext, and ASS gives us fades, slides and boxes.
const BOLD = 'Space Grotesk';          // bundled assets/fonts/SpaceGrotesk-Bold.ttf
const MEDIUM = 'Space Grotesk Medium'; // bundled assets/fonts/SpaceGrotesk-Medium.ttf

// '#rrggbb' + opacity (0..1) -> ASS &HAABBGGRR
function color(hex, opacity = 1) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '') || [0, 'ffffff'];
  const [r, g, b] = [0, 2, 4].map(i => m[1].substr(i, 2));
  const a = Math.round((1 - opacity) * 255).toString(16).padStart(2, '0');
  return `&H${a}${b}${g}${r}`.toUpperCase();
}

function esc(text) {
  return String(text || '').replace(/\\/g, '/').replace(/[{}]/g, m => (m === '{' ? '(' : ')')).replace(/\r?\n/g, '\\N');
}

function ts(t) {
  t = Math.max(0, t);
  const cs = Math.round(t * 100);
  const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60, c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

class Ass {
  constructor(W, H) { this.W = W; this.H = H; this.S = Math.min(W, H); this.events = []; }

  // Generic positioned text. an = numpad alignment (1..9).
  text({ text, start, end, x, y, an = 5, size = 0.07, font = BOLD, bold = true, fg = '#ffffff', box = null, boxOpacity = 0.55,
    fade = 0.5, slideFrom = null, outline = 0, layer = 1 }) {
    const px = Math.round(this.S * size);
    const tags = [`\\an${an}`, `\\fn${font}`, `\\fs${px}`, `\\b${bold ? 1 : 0}`, `\\1c${color(fg).slice(0, 2)}${color(fg).slice(4)}&`, `\\1a&H00&`];
    if (box) {
      tags.push('\\bord' + Math.round(px * 0.35), `\\3c&H${color(box).slice(4)}&`, `\\3a&H${Math.round((1 - boxOpacity) * 255).toString(16).padStart(2, '0')}&`, '\\shad0');
    } else {
      tags.push('\\bord' + (outline || Math.max(1, Math.round(px * 0.04))), '\\3c&H000000&', '\\3a&H60&', '\\shad0');
    }
    const fms = Math.round(Math.min(fade, (end - start) / 2) * 1000);
    if (fms > 0) tags.push(`\\fad(${fms},${fms})`);
    if (slideFrom != null) tags.push(`\\move(${Math.round(slideFrom)},${Math.round(y)},${Math.round(x)},${Math.round(y)},0,450)`);
    else tags.push(`\\pos(${Math.round(x)},${Math.round(y)})`);
    this.events.push({ layer, start, end, style: box ? 'Box' : 'Default', text: `{${tags.join('')}}${esc(text)}` });
  }

  caption(text, start, end, portrait) {
    const px = Math.round(this.S * (portrait ? 0.062 : 0.048));
    this.events.push({ layer: 5, start, end, style: 'Default',
      text: `{\\an2\\pos(${this.W / 2},${Math.round(this.H * (portrait ? 0.72 : 0.93))})\\fn${BOLD}\\fs${px}\\b1\\bord${Math.max(2, Math.round(px * 0.09))}\\3c&H000000&\\shad0}${esc(text)}` });
  }

  toString() {
    return `[Script Info]
ScriptType: v4.00+
PlayResX: ${this.W}
PlayResY: ${this.H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${BOLD},48,&H00FFFFFF,&H00FFFFFF,&H60000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,5,40,40,40,1
Style: Box,${BOLD},48,&H00FFFFFF,&H00FFFFFF,&H73000000,&H73000000,-1,0,0,0,100,100,0,0,3,12,0,5,40,40,40,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${this.events.sort((a, b) => a.start - b.start).map(e => `Dialogue: ${e.layer},${ts(e.start)},${ts(e.end)},${e.style},,0,0,0,,${e.text}`).join('\n')}
`;
  }

  get empty() { return this.events.length === 0; }
}

module.exports = { Ass, color, esc, ts, BOLD, MEDIUM };
