// Turns project.json into a finished video with ffmpeg.
//
// 1. Each timeline item (clip, photo, title card, fundraiser card) is rendered to a
//    normalized segment (same size, fps, pixel format, 48k stereo audio).
// 2. Segments are joined with the concat demuxer (no re-encode).
// 3. One final pass adds overlays (animated text, lower thirds, subscribe button,
//    images, fundraiser corner card, captions), mixes music (ducked under speech)
//    and voiceover, and normalizes loudness.
//
// All text is drawn with libass from generated .ass files using the bundled
// Space Grotesk font. ffmpeg runs with cwd = <project>/.iapyx/work and filters only
// reference files there by relative name, which avoids Windows path escaping issues.
const fs = require('fs');
const path = require('path');
const media = require('./media');
const { Ass } = require('./ass');
const PROFILES = require('./profiles.json');

const FONTS_DIR = path.join(__dirname, '..', '..', 'assets', 'fonts').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);

const num = (v, d) => (v === undefined || v === null || v === '' || isNaN(+v) ? d : +v);
const hex = c => (/^#?[0-9a-f]{6}$/i.test(c || '') ? '0x' + c.replace('#', '') : null);

function itemDuration(it) {
  if (it.type === 'clip') return Math.max(0.1, num(it.out, 0) - num(it.in, 0));
  return Math.max(0.5, num(it.duration, 5));
}

// Video items plus the fundraiser end card, if enabled.
function sequence(project) {
  const items = [...((project.timeline && project.timeline.video) || [])];
  const f = project.fundraiser || {};
  if (f.enabled && f.url && (f.placement || 'end') === 'end') {
    items.push({ id: 'fundraiser', type: 'fundraiser', duration: num(f.duration, 8), fadeIn: 0.5, fadeOut: 0.8, chapter: f.chapter || null });
  }
  return items;
}

function timelineDuration(project) { return sequence(project).reduce((a, it) => a + itemDuration(it), 0); }

function fmtClock(t) { t = Math.floor(t); const h = Math.floor(t / 3600), m = Math.floor(t % 3600 / 60), s = t % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); }

function chapters(project) {
  let t = 0; const out = [];
  for (const it of sequence(project)) {
    if (it.chapter) out.push(`${fmtClock(t)} ${it.chapter}`);
    t += itemDuration(it);
  }
  if (out.length && !out[0].startsWith('0:00 ')) out.unshift('0:00 Intro');
  return out;
}

function shortUrl(u) {
  try { const x = new URL(u); return (x.host + x.pathname).replace(/^www\./, '').replace(/\/$/, ''); } catch { return u; }
}

class Renderer {
  constructor(dir, project, { profileName, onProgress, onLog } = {}) {
    this.dir = dir;
    // Resolve project-relative paths (e.g. assets/music/x.mp3) to absolute ones.
    this.project = JSON.parse(JSON.stringify(project), (k, v) => (k === 'src' && typeof v === 'string' && v && !path.isAbsolute(v) ? path.join(dir, v) : v));
    this.project.timeline = { video: [], overlays: [], music: [], voice: [], ...(this.project.timeline || {}) };
    this.profileName = PROFILES[profileName || project.profile] ? (profileName || project.profile) : 'YouTube (16:9 1080p)';
    this.p = PROFILES[this.profileName];
    this.work = path.join(dir, '.iapyx', 'work');
    this.onProgress = onProgress || (() => {});
    this.onLog = onLog || (() => {});
    this.cancelled = false;
    this.proc = null;
  }

  log(s) { this.onLog(s); }
  get portrait() { return this.p.height > this.p.width; }

  prep() {
    fs.rmSync(this.work, { recursive: true, force: true });
    fs.mkdirSync(path.join(this.work, 'fonts'), { recursive: true });
    for (const f of fs.readdirSync(FONTS_DIR)) if (f.endsWith('.ttf')) fs.copyFileSync(path.join(FONTS_DIR, f), path.join(this.work, 'fonts', f));
  }

  ff(args, total) {
    if (this.cancelled) throw new Error('Cancelled');
    return media.ffmpeg(args, { cwd: this.work, onSpawn: p => { this.proc = p; }, onStderr: s => total && media.progress(s, total, f => this._sub && this._sub(f)) });
  }

  cancel() { this.cancelled = true; try { this.proc && this.proc.kill(); } catch { /* already gone */ } }

  writeAss(name, ass) { fs.writeFileSync(path.join(this.work, name), ass.toString()); return `subtitles=f=${name}:fontsdir=fonts`; }

  // Scale/pad/crop/blur chain that turns any input into W x H.
  fitChain(inLabel, mode, outLabel, W = this.p.width, H = this.p.height) {
    if (mode === 'fill') return `[${inLabel}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1[${outLabel}]`;
    if (mode === 'fit') return `[${inLabel}]scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[${outLabel}]`;
    // 'blur': fit on top of a blurred, filled copy (good for vertical phone video and old photos)
    const w4 = Math.round(W / 8) * 2, h4 = Math.round(H / 8) * 2;
    return `[${inLabel}]split=2[bg${outLabel}][fg${outLabel}];` +
      `[bg${outLabel}]scale=${w4}:${h4}:force_original_aspect_ratio=increase,crop=${w4}:${h4},boxblur=8:2,scale=${W}:${H},eq=brightness=-0.08[bb${outLabel}];` +
      `[fg${outLabel}]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff${outLabel}];` +
      `[bb${outLabel}][ff${outLabel}]overlay=(W-w)/2:(H-h)/2,setsar=1[${outLabel}]`;
  }

  vfades(it, D) {
    const f = []; const fi = num(it.fadeIn, 0), fo = num(it.fadeOut, 0);
    if (fi > 0) f.push(`fade=t=in:st=0:d=${fi}`);
    if (fo > 0) f.push(`fade=t=out:st=${Math.max(0, D - fo)}:d=${fo}`);
    return f.map(x => ',' + x).join('');
  }
  afades(it, D) {
    const f = []; const fi = num(it.fadeIn, 0), fo = num(it.fadeOut, 0);
    if (fi > 0) f.push(`afade=t=in:st=0:d=${fi}`);
    if (fo > 0) f.push(`afade=t=out:st=${Math.max(0, D - fo)}:d=${fo}`);
    return f.map(x => ',' + x).join('');
  }

  encodeArgs() {
    return ['-c:v', 'libx264', '-preset', this.p.preset || 'medium', '-crf', String(this.p.crf || 18), '-pix_fmt', 'yuv420p',
      '-r', String(this.p.fps), '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-ac', '2'];
  }

  async segment(it, i, out) {
    const { width: W, height: H, fps } = this.p;
    const D = itemDuration(it);
    const sil = ['-f', 'lavfi', '-t', String(D), '-i', 'anullsrc=r=48000:cl=stereo'];
    let args;

    if (it.type === 'clip') {
      if (!it.src || !fs.existsSync(it.src)) throw new Error(`Clip not found (item ${i + 1}): ${it.src}`);
      const info = await media.probe(it.src);
      const vol = num(it.volume, 1);
      const useAudio = info.hasAudio && vol > 0;
      const vf = `${this.fitChain('0:v', it.fit || 'blur', 'fit')};[fit]fps=${fps},format=yuv420p${this.vfades(it, D)}[v]`;
      const af = useAudio
        ? `[0:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${vol}${this.afades(it, D)},apad,atrim=0:${D}[a]`
        : `[1:a]atrim=0:${D}[a]`;
      args = ['-ss', String(num(it.in, 0)), '-t', String(D), '-i', it.src, ...(useAudio ? [] : sil),
        '-filter_complex', `${vf};${af}`, '-map', '[v]', '-map', '[a]'];
    } else if (it.type === 'image') {
      if (!it.src || !fs.existsSync(it.src)) throw new Error(`Photo not found (item ${i + 1}): ${it.src}`);
      const frames = Math.max(1, Math.round(D * fps));
      const z = 0.12;
      const motion = it.motion || 'zoom-in';
      const zExpr = motion === 'zoom-out' ? `${1 + z}-${z}*on/${frames}` : motion === 'none' ? '1' : motion.startsWith('pan') ? `${1 + z}` : `1+${z}*on/${frames}`;
      const xExpr = motion === 'pan-left' ? `(iw-iw/zoom)*(1-on/${frames})` : motion === 'pan-right' ? `(iw-iw/zoom)*on/${frames}` : 'iw/2-(iw/zoom/2)';
      // compose at 2x so the slow zoom stays smooth, then zoompan back down to W x H
      const vf = `[0:v]format=rgb24[src];${this.fitChain('src', it.fit || 'blur', 'fit', W * 2, H * 2)};` +
        `[fit]zoompan=z='${zExpr}':x='${xExpr}':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${fps},format=yuv420p${this.vfades(it, D)}[v]`;
      args = ['-loop', '1', '-framerate', String(fps), '-t', String(D), '-i', it.src, ...sil,
        '-filter_complex', vf, '-map', '[v]', '-map', '1:a'];
    } else if (it.type === 'title') {
      const ass = new Ass(W, H);
      const hasSub = !!it.sub;
      if (it.text) ass.text({ text: it.text, start: 0, end: D, x: W / 2, y: hasSub ? H / 2 - ass.S * 0.03 : H / 2, an: hasSub ? 2 : 5, size: num(it.size, 0.095), fg: it.color || '#ffffff', fade: 0.6 });
      if (hasSub) ass.text({ text: it.sub, start: 0.3, end: D, x: W / 2, y: H / 2 + ass.S * 0.03, an: 8, size: 0.042, font: 'Space Grotesk Medium', bold: false, fg: it.subColor || '#c9d3e0', fade: 0.6 });
      const bg = hex(it.bg) || '0x0a0c0e';
      const vf = `${ass.empty ? 'null' : this.writeAss(`seg${i}.ass`, ass)},format=yuv420p${this.vfades(it, D)}`;
      args = ['-f', 'lavfi', '-i', `color=c=${bg}:s=${W}x${H}:r=${fps}:d=${D}`, ...sil, '-vf', vf, '-map', '0:v', '-map', '1:a'];
    } else if (it.type === 'fundraiser') {
      const f = this.project.fundraiser;
      const ass = new Ass(W, H);
      const S = ass.S;
      const qrSize = Math.round(S * 0.42);
      const qr = f.showQr !== false && await this.qr(f.url, qrSize);
      const side = qr && !this.portrait; // QR to the right, text left
      const x = side ? W * 0.08 : W / 2, an = side ? 4 : 5;
      const y0 = side ? H * 0.36 : (qr ? H * 0.2 : H * 0.38);
      ass.text({ text: f.title || 'Support the fundraiser', start: 0, end: D, x, y: y0, an, size: 0.075, fade: 0.6 });
      if (f.note) ass.text({ text: f.note, start: 0.3, end: D, x, y: y0 + S * 0.1, an, size: 0.038, font: 'Space Grotesk Medium', bold: false, fg: '#c9d3e0', fade: 0.6 });
      ass.text({ text: shortUrl(f.url), start: 0.5, end: D, x, y: side ? H * 0.66 : (qr ? H * 0.82 : H * 0.6), an, size: 0.034, font: 'Space Grotesk Medium', bold: false, fg: '#8fb3e0', fade: 0.6 });
      const bg = hex(f.bg) || '0x0a0c0e';
      const inputs = ['-f', 'lavfi', '-i', `color=c=${bg}:s=${W}x${H}:r=${fps}:d=${D}`, ...sil];
      let vf = `[0:v]null[t0]`;
      if (qr) {
        inputs.push('-loop', '1', '-t', String(D), '-i', qr);
        const qx = side ? `W*0.92-w` : '(W-w)/2', qy = side ? '(H-h)/2' : '(H-h)/2+H*0.04';
        vf += `;[2:v]format=rgba,fade=t=in:st=0.6:d=0.6:alpha=1[q];[t0][q]overlay=${qx}:${qy}:shortest=1[t1]`;
      } else vf += ';[t0]null[t1]';
      vf += `;[t1]${this.writeAss(`seg${i}.ass`, ass)},format=yuv420p${this.vfades(it, D)}[v]`;
      args = [...inputs, '-filter_complex', vf, '-map', '[v]', '-map', '1:a'];
    } else {
      throw new Error(`Unknown timeline item type "${it.type}" (item ${i + 1})`);
    }
    await this.ff(['-y', ...args, '-t', String(D), ...this.encodeArgs(), out], D);
  }

  async qr(url, size) {
    try {
      const QR = require('qrcode');
      await QR.toFile(path.join(this.work, 'qr.png'), url, { width: size, margin: 2, color: { dark: '#000000', light: '#ffffff' } });
      return 'qr.png';
    } catch (e) { this.log('QR code skipped: ' + e.message); return null; }
  }

  // Captions from per-clip transcripts, mapped onto the timeline.
  captionCues() {
    const tdir = path.join(this.dir, '.iapyx', 'transcripts');
    let lib = [];
    try { lib = JSON.parse(fs.readFileSync(path.join(this.dir, 'library.json'), 'utf8')); } catch { /* none yet */ }
    const idOf = p => (lib.find(c => c.path.toLowerCase() === String(p).toLowerCase()) || {}).id;
    let off = 0; const cues = [];
    for (const it of sequence(this.project)) {
      const D = itemDuration(it);
      if (it.type === 'clip' && it.captions !== false) {
        const id = idOf(it.src);
        const tf = id && path.join(tdir, id + '.json');
        if (tf && fs.existsSync(tf)) {
          const a0 = num(it.in, 0), a1 = num(it.out, 0);
          for (const s of JSON.parse(fs.readFileSync(tf, 'utf8')).segments || []) {
            if (s.end > a0 && s.start < a1) cues.push({ start: Math.max(s.start, a0) - a0 + off, end: Math.min(s.end, a1) - a0 + off, text: s.text.trim() });
          }
        }
      }
      off += D;
    }
    return cues;
  }

  srt(cues) {
    const t = x => { const ms = Math.round(x * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
    return cues.map((c, i) => `${i + 1}\n${t(c.start)} --> ${t(c.end)}\n${c.text}\n`).join('\n');
  }

  overlays(total, ass) {
    const { width: W, height: H } = this.p;
    const S = ass.S;
    const images = [];
    const list = [...(this.project.timeline.overlays || [])];
    const f = this.project.fundraiser || {};
    if (f.enabled && f.url && f.placement === 'overlay') list.push({ type: 'fundraiser', start: num(f.at, 0), end: num(f.at, 0) + num(f.duration, 8) });
    const P = {
      center: [5, W / 2, H / 2], top: [8, W / 2, H * 0.07], bottom: [2, W / 2, H * 0.86],
      'top-left': [7, W * 0.05, H * 0.06], 'top-right': [9, W * 0.95, H * 0.06],
      'bottom-left': [1, W * 0.05, H * 0.92], 'bottom-right': [3, W * 0.95, H * 0.92]
    };
    const IP = {
      center: ['(W-w)/2', '(H-h)/2'], top: ['(W-w)/2', 'H*0.06'], bottom: ['(W-w)/2', 'H*0.94-h'],
      'top-left': ['W*0.04', 'H*0.05'], 'top-right': ['W*0.96-w', 'H*0.05'],
      'bottom-left': ['W*0.04', 'H*0.95-h'], 'bottom-right': ['W*0.96-w', 'H*0.95-h']
    };
    const ly = this.portrait ? H * 0.66 : H * 0.8; // lower-third baseline
    for (const o of list) {
      const st = Math.max(0, num(o.start, 0));
      const en = Math.min(total, num(o.end, st + 4));
      if (en <= st) continue;
      const fade = num(o.fade, 0.4);
      if (o.type === 'text') {
        const [an, x, y] = P[o.position || 'center'] || P.center;
        ass.text({ text: o.text, start: st, end: en, x, y, an, size: num(o.size, 0.07), fg: o.color || '#ffffff', box: o.box ? '#000000' : null, fade });
      } else if (o.type === 'lowerthird') {
        const x = W * 0.06;
        ass.text({ text: o.text, start: st, end: en, x, y: ly, an: 1, size: 0.052, box: '#0a0c0e', boxOpacity: 0.8, fade, slideFrom: -W * 0.4 });
        if (o.sub) ass.text({ text: o.sub, start: st + 0.15, end: en, x, y: ly + S * 0.075, an: 1, size: 0.032, font: 'Space Grotesk Medium', bold: false, fg: '#ffffff', box: o.color || '#6992bf', boxOpacity: 0.95, fade, slideFrom: -W * 0.4 });
      } else if (o.type === 'subscribe') {
        const x = W * 0.06, y = this.portrait ? H * 0.8 : H * 0.88;
        ass.text({ text: o.text || 'SUBSCRIBE', start: st, end: en, x, y, an: 1, size: 0.048, box: o.color || '#cc0000', boxOpacity: 1, fade, slideFrom: -W * 0.3 });
        if (o.sub !== '') ass.text({ text: o.sub || 'and turn on notifications', start: st + 0.3, end: en, x, y: y + S * 0.065, an: 1, size: 0.028, font: 'Space Grotesk Medium', bold: false, box: '#000000', boxOpacity: 0.6, fade, slideFrom: -W * 0.3 });
      } else if (o.type === 'fundraiser') {
        ass.text({ text: `${f.title || 'Support the fundraiser'}\n${shortUrl(f.url)}`, start: st, end: en, x: W * 0.05, y: this.portrait ? H * 0.2 : H * 0.12, an: 7, size: 0.034, box: '#0a0c0e', boxOpacity: 0.8, fade, slideFrom: -W * 0.4 });
      } else if (o.type === 'image' && o.src && fs.existsSync(o.src)) {
        const [x, y] = IP[o.position || 'center'] || IP.center;
        images.push({ src: o.src, x, y, st, en, w: Math.round(W * num(o.size, 0.3) / 2) * 2, fade: Math.min(fade, (en - st) / 2) || 0.01 });
      }
    }
    return images;
  }

  async run() {
    this.prep();
    const items = sequence(this.project);
    if (!items.length) throw new Error('The timeline is empty. Add clips, photos or title cards first.');
    const total = timelineDuration(this.project);
    const segs = [];
    for (let i = 0; i < items.length; i++) {
      const out = `seg${String(i).padStart(4, '0')}.mp4`;
      const stage = `Rendering part ${i + 1} of ${items.length}`;
      this.onProgress({ stage, pct: (i / items.length) * 0.6 });
      this._sub = f => this.onProgress({ stage, pct: ((i + f) / items.length) * 0.6 });
      const it = items[i];
      this.log(`[${i + 1}/${items.length}] ${it.type} ${it.label || it.text || path.basename(it.src || '')}`);
      await this.segment(it, i, out);
      segs.push(out);
    }
    fs.writeFileSync(path.join(this.work, 'list.txt'), segs.map(s => `file '${s}'`).join('\n'));
    this.onProgress({ stage: 'Joining parts', pct: 0.62 });
    await this.ff(['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', 'base.mp4']);

    // ---- final pass ----
    const { width: W, height: H } = this.p;
    const inputs = ['-i', 'base.mp4'];
    const fg = [];
    const ass = new Ass(W, H);
    const images = this.overlays(total, ass);

    const caps = this.project.captions || {};
    const cues = caps.enabled ? this.captionCues() : [];
    if (caps.enabled && caps.mode === 'burned') cues.forEach(c => ass.caption(c.text, c.start, c.end, this.portrait));

    let cur = '0:v';
    images.forEach((o, n) => {
      const k = inputs.filter(x => x === '-i').length;
      inputs.push('-loop', '1', '-t', String(o.en), '-i', o.src);
      fg.push(`[${k}:v]scale=${o.w}:-2,format=rgba,fade=t=in:st=${o.st}:d=${o.fade}:alpha=1,fade=t=out:st=${o.en - o.fade}:d=${o.fade}:alpha=1[img${n}]`);
      fg.push(`[${cur}][img${n}]overlay=x=${o.x}:y=${o.y}:enable='between(t,${o.st},${o.en})':eof_action=pass[vi${n}]`);
      cur = `vi${n}`;
    });
    fg.push(`[${cur}]${ass.empty ? 'null' : this.writeAss('overlay.ass', ass)},format=yuv420p[vout]`);

    // audio: speech bus = clip audio + voiceover; music is ducked under it
    const fmt = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
    const addInput = src => { const k = inputs.filter(x => x === '-i').length; inputs.push('-i', src); return k; };
    fg.push(`[0:a]${fmt}[a0]`);
    const speech = ['[a0]'];
    for (const v of (this.project.timeline.voice || []).filter(v => v.src && fs.existsSync(v.src))) {
      const k = addInput(v.src);
      const ms = Math.round(Math.max(0, num(v.start, 0)) * 1000);
      fg.push(`[${k}:a]atrim=start=${num(v.in, 0)},asetpts=PTS-STARTPTS,${fmt},volume=${num(v.volume, 1)},adelay=${ms}|${ms}[vo${k}]`);
      speech.push(`[vo${k}]`);
    }
    fg.push(speech.length > 1 ? `${speech.join('')}amix=inputs=${speech.length}:duration=first:normalize=0[speech]` : '[a0]anull[speech]');

    const music = (this.project.timeline.music || []).filter(m => m.src && fs.existsSync(m.src));
    const lufs = num(this.p.lufs, -14);
    const ln = `loudnorm=I=${lufs}:TP=-1.5:LRA=11,aresample=48000`;
    if (music.length) {
      const ducked = [], plain = [];
      for (const m of music) {
        const k = addInput(m.src);
        const st = Math.max(0, num(m.start, 0));
        const info = await media.probe(m.src).catch(() => ({ duration: 0 }));
        const avail = Math.max(0.1, (info.duration || total) - num(m.in, 0));
        const dur = Math.min(num(m.duration, avail), avail, Math.max(0.1, total - st));
        const fi = Math.min(num(m.fadeIn, 1), dur / 2), fo = Math.min(num(m.fadeOut, 3), dur / 2);
        const ms = Math.round(st * 1000);
        fg.push(`[${k}:a]atrim=start=${num(m.in, 0)}:duration=${dur},asetpts=PTS-STARTPTS,${fmt},volume=${num(m.volume, 0.35)}` +
          `${fi > 0 ? `,afade=t=in:st=0:d=${fi}` : ''}${fo > 0 ? `,afade=t=out:st=${Math.max(0, dur - fo)}:d=${fo}` : ''},adelay=${ms}|${ms}[m${k}]`);
        (m.duck === false ? plain : ducked).push(`[m${k}]`);
      }
      const mix = ['[voice]'];
      if (ducked.length) {
        fg.push('[speech]asplit=2[voice][sc]');
        fg.push(`${ducked.join('')}amix=inputs=${ducked.length}:duration=longest:normalize=0[dm]`);
        fg.push('[dm][sc]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[ducked]');
        mix.push('[ducked]');
      } else fg.push('[speech]anull[voice]');
      mix.push(...plain);
      fg.push(`${mix.join('')}amix=inputs=${mix.length}:duration=first:normalize=0,${ln}[aout]`);
    } else {
      fg.push(`[speech]${ln}[aout]`);
    }

    const exportsDir = path.join(this.dir, 'exports');
    fs.mkdirSync(exportsDir, { recursive: true });
    const safe = s => String(s).replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'video';
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    const outFile = path.join(exportsDir, `${safe(this.project.name)}_${safe(this.profileName)}_${stamp}.mp4`);
    const stage = 'Final pass: overlays, music, loudness';
    this.onProgress({ stage, pct: 0.65 });
    this._sub = f => this.onProgress({ stage, pct: 0.65 + f * 0.35 });
    await this.ff(['-y', ...inputs, '-filter_complex', fg.join(';'), '-map', '[vout]', '-map', '[aout]', '-t', String(total),
      ...this.encodeArgs(), '-movflags', '+faststart', 'final.mp4'], total);
    fs.copyFileSync(path.join(this.work, 'final.mp4'), outFile);
    if (caps.enabled && caps.mode !== 'burned' && cues.length) fs.writeFileSync(outFile.replace(/\.mp4$/, '.srt'), this.srt(cues));
    this.onProgress({ stage: 'Done', pct: 1 });
    return { file: outFile, duration: total, chapters: chapters(this.project) };
  }
}

function render(dir, project, opts) { const r = new Renderer(dir, project, opts); return { renderer: r, promise: r.run() }; }

module.exports = { render, Renderer, PROFILES, timelineDuration, chapters, sequence, itemDuration, shortUrl, fmtClock };
