// Turns the edit into a video.
//
// 1. Each segment is encoded on its own (graded, scaled, constant frame rate, PCM audio
//    with tiny fades so jump cuts don't click). Segments are cached by their content,
//    so a revision only re-encodes the parts that changed.
// 2. The optional fundraiser end card is drawn (title, note, link, QR code).
// 3. Segments are joined with ffmpeg's concat demuxer (no re-encode).
// 4. One last pass lays the music under the voice (ducked while you talk, muted where
//    asked, faded in and out) and normalizes loudness for YouTube (-14 LUFS).
//
// The preview runs the same steps at 720p, so what you review is what you get.
// ffmpeg runs with cwd set to the cache folder and filters only name files there,
// which avoids Windows path escaping in filter strings.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const media = require('./media');
const grade = require('./grade');
const { Ass } = require('./ass');
const { segLen, fpsOf, cuePlacements, normFx } = require('./edit');
const { sideFor } = require('./multicam');

const PROFILES = {
  'YouTube 1080p': { width: 1920, height: 1080, crf: 18, preset: 'medium' },
  'YouTube 4K': { width: 3840, height: 2160, crf: 18, preset: 'medium' },
  'Vertical 1080x1920 (Shorts, TikTok, Reels)': { width: 1080, height: 1920, crf: 18, preset: 'medium' }
};
const PREVIEW = { width: 1280, height: 720, crf: 24, preset: 'veryfast' };
const FONTS_DIR = path.join(__dirname, '..', '..', 'assets', 'fonts').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);

const hash = o => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 16);
const shortUrl = u => { try { const x = new URL(u); return (x.host + x.pathname).replace(/^www\./, '').replace(/\/$/, ''); } catch { return u; } };
const abs = (dir, p) => (path.isAbsolute(p) ? p : path.join(dir, p));

function profileFor(p, kind) {
  const fin = PROFILES[p.render.profile] || PROFILES['YouTube 1080p'];
  if (kind !== 'preview') return fin;
  return fin.height > fin.width ? { ...PREVIEW, width: 720, height: 1280 } : PREVIEW;
}

function endCardLength(p) { const f = p.fundraiser || {}; return f.enabled && f.url ? Math.max(3, +f.duration || 8) : 0; }

// Split a segment (source time a..b of one talking-head clip) into pieces: plain
// talking head, or b-roll over the talking-head audio. Audio only fades at the
// segment's own edges (jump cuts), so b-roll cutaways don't dip the voice.
function pieces(s, broll) {
  const cover = broll.filter(b => b.clip === s.clip && b.t < s.out && b.t + b.dur > s.in)
    .map(b => ({ b, a: Math.max(s.in, b.t), e: Math.min(s.out, b.t + b.dur) })).sort((x, y) => x.a - y.a);
  const out = [];
  let t = s.in;
  for (const c of cover) {
    if (c.a < t) c.a = t;
    if (c.e - c.a < 0.2) continue;
    if (c.a - t >= 0.05) out.push({ a: t, b: c.a });
    else if (out.length) out[out.length - 1].b = c.a;
    out.push({ a: c.a, b: c.e, broll: c.b });
    t = c.e;
  }
  if (s.out - t >= 0.05) out.push({ a: t, b: s.out });
  else if (out.length) out[out.length - 1].b = s.out;
  if (!out.length) out.push({ a: s.in, b: s.out });
  out[0].fadeIn = true; out[out.length - 1].fadeOut = true;
  return out;
}

// Fill the frame, except for footage that's a very different shape (vertical phone
// video in a 16:9 edit): that sits on a blurred copy of itself.
const shapeCache = new Map();
async function fitFilter(src, W, H) {
  if (!shapeCache.has(src)) { const i = await media.probe(src); shapeCache.set(src, i.width && i.height ? i.width / i.height : W / H); }
  const r = shapeCache.get(src), R = W / H;
  if (Math.abs(Math.log(r / R)) < 0.35) return `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
  const w4 = Math.round(W / 8) * 2, h4 = Math.round(H / 8) * 2;
  return `split=2[bg][fg];[bg]scale=${w4}:${h4}:force_original_aspect_ratio=increase,crop=${w4}:${h4},boxblur=8:2,scale=${W}:${H},eq=brightness=-0.08[bb];` +
    `[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff];[bb][ff]overlay=(W-w)/2:(H-h)/2`;
}

class Builder {
  constructor(dir, project, { onProgress } = {}) {
    this.dir = dir; this.p = project;
    this.onProgress = onProgress || (() => {});
    this.proc = null; this.cancelled = false;
  }
  cancel() { this.cancelled = true; try { this.proc && this.proc.kill(); } catch { /* gone */ } }
  ff(args, cwd, total, sub) {
    if (this.cancelled) throw new Error('Cancelled');
    return media.ffmpeg(args, { cwd, onSpawn: pr => { this.proc = pr; }, onStderr: s => sub && media.progress(s, total, sub) });
  }

  // kind: 'preview' or 'final'
  async build(kind, outFile) {
    const p = this.p;
    if (!p.segments.length) throw new Error('Nothing to build yet. Add footage and press "Put it together" first.');
    const prof = profileFor(p, kind);
    const fps = fpsOf(p.clips);
    const cache = path.join(this.dir, '.iapyx', 'segments');
    fs.mkdirSync(cache, { recursive: true });
    const W = prof.width, H = prof.height;

    const total = p.segments.reduce((a, s) => a + segLen(s), 0);
    let done = 0;
    const list = [];
    const g = grade.normalize(p.grade);
    const lutStamp = g.lut && fs.existsSync(g.lut) ? fs.statSync(g.lut).mtimeMs : 0;
    let lutName = null;
    if (g.lut) {
      if (!fs.existsSync(g.lut)) throw new Error(`LUT file not found: ${g.lut}`);
      lutName = 'lut-' + hash(g.lut) + '.cube';
      fs.copyFileSync(g.lut, path.join(cache, lutName));
    }
    // b-roll gets the same look without the camera LUT (it's usually from other cameras)
    const gB = { ...g }; delete gB.lut;
    // the other camera angle has its own look (and LUT) when one was set
    const gS = p.gradeSide ? grade.normalize(p.gradeSide) : g;
    let lutS = lutName;
    if (p.gradeSide) {
      lutS = null;
      if (gS.lut) {
        if (!fs.existsSync(gS.lut)) throw new Error(`LUT file not found: ${gS.lut}`);
        lutS = 'lut-' + hash(gS.lut) + '.cube';
        fs.copyFileSync(gS.lut, path.join(cache, lutS));
      }
    }
    for (let i = 0; i < p.segments.length; i++) {
      const s = p.segments[i];
      const clip = p.clips.find(c => c.id === s.clip);
      if (!clip) throw new Error(`Part ${i + 1} of the edit points to a clip that is no longer in the footage folder.`);
      if (!fs.existsSync(clip.src)) throw new Error(`Footage not found: ${clip.src}. Is the drive plugged in?`);
      const label = `${kind === 'preview' ? 'Preview' : 'Render'}: part ${i + 1} of ${p.segments.length}`;
      for (const pc of pieces(s, p.broll || [])) {
        const L = pc.b - pc.a;
        const br = pc.broll;
        if (br && !fs.existsSync(br.src)) throw new Error(`B-roll clip not found: ${br.src}. Is the drive plugged in?`);
        const bIn = br ? br.srcIn + (pc.a - br.t) : 0;
        // side angle: the same moment from the second camera (picture only)
        const sf = !br && s.angle === 'side' ? sideFor(p, s.clip, pc.a, pc.b) : null;
        if (sf && !fs.existsSync(sf.clip.src)) throw new Error(`Side camera clip not found: ${sf.clip.src}. Is the drive plugged in?`);
        const sIn = sf ? Math.max(0, pc.a + sf.offset) : 0;
        // layer 4 touches: punch-in zoom on the talking head, and how the part comes in
        const fx = normFx(s.fx) || {};
        const nextFx = normFx((p.segments[i + 1] || {}).fx) || {};
        const zoom = !br && fx.zoom ? 1 + fx.zoom / 100 : 0;
        const vIn = pc.fadeIn && fx.tin ? fx.tin : null;
        const vOut = pc.fadeOut && nextFx.tin === 'dip';
        const key = hash({ v: 4, zoom, vIn, vOut, src: clip.src, size: clip.size, a: pc.a, b: pc.b, fi: pc.fadeIn, fo: pc.fadeOut, g, lutStamp, W, H, crf: prof.crf, preset: prof.preset, fps,
          br: br ? { src: br.src, at: +bIn.toFixed(3) } : null, side: sf ? { src: sf.clip.src, at: +sIn.toFixed(3), g: p.gradeSide ? gS : null } : null });
        const seg = path.join(cache, key + '.mkv');
        if (!fs.existsSync(seg)) {
          this.onProgress({ stage: label, pct: done / total * 0.85 });
          const fit = br ? await fitFilter(br.src, W, H) : sf ? await fitFilter(sf.clip.src, W, H) : `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
          const zf = zoom ? `scale=${Math.round(W * zoom / 2) * 2}:${Math.round(H * zoom / 2) * 2},crop=${W}:${H}` : null;
          const td = Math.min(vIn === 'fade' ? 0.5 : 0.3, L / 3);
          const tf = vIn === 'flash' ? `fade=t=in:st=0:d=${td.toFixed(3)}:color=white` : vIn ? `fade=t=in:st=0:d=${td.toFixed(3)}` : null;
          const of = vOut ? `fade=t=out:st=${Math.max(0, L - Math.min(0.3, L / 3)).toFixed(3)}:d=${Math.min(0.3, L / 3).toFixed(3)}` : null;
          const vf = [fit, zf, 'setsar=1', `fps=${fps}`, grade.filter(br ? gB : sf ? gS : g, { lutName: br ? null : sf ? lutS : lutName }), tf, of, 'format=yuv420p'].filter(Boolean).join(',');
          const fade = Math.min(0.012, L / 4);
          const af = ['aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo', pc.fadeIn && `afade=t=in:st=0:d=${fade}`, pc.fadeOut && `afade=t=out:st=${Math.max(0, L - fade).toFixed(3)}:d=${fade}`].filter(Boolean).join(',');
          const args = ['-y'];
          const still = br && (br.photo || /\.(jpe?g|png|webp|bmp|tiff?)$/i.test(br.src));
          if (still) args.push('-loop', '1', '-framerate', String(fps), '-t', String(L), '-i', br.src);
          else if (br) args.push('-ss', bIn.toFixed(3), '-t', String(L), '-i', br.src);
          else if (sf) args.push('-ss', sIn.toFixed(3), '-t', String(L), '-i', sf.clip.src);
          args.push('-ss', String(pc.a), '-t', String(L), '-i', clip.src);
          const ai = br || sf ? 1 : 0;
          if (!clip.hasAudio) args.push('-f', 'lavfi', '-t', String(L), '-i', 'anullsrc=r=48000:cl=stereo');
          // tpad holds the last frame if a b-roll clip is a little shorter than its slot
          args.push('-map', '0:v:0', '-map', clip.hasAudio ? `${ai}:a:0` : `${ai + 1}:a:0`, '-vf', vf + (br || sf ? `,tpad=stop_mode=clone:stop_duration=${L.toFixed(3)}` : ''), '-af', af,
            '-t', String(L), '-c:v', 'libx264', '-preset', prof.preset, '-crf', String(prof.crf), '-g', '60',
            '-c:a', 'pcm_s16le', '-map_metadata', '-1', key + '.tmp.mkv');
          await this.ff(args, cache, L, f => this.onProgress({ stage: label, pct: (done + f * L) / total * 0.85 }));
          fs.renameSync(path.join(cache, key + '.tmp.mkv'), seg);
        }
        done += L;
        list.push(seg);
      }
    }

    // layer 3 inserts after the talking (e.g. photos over a song), each with its own song
    const mont = { files: [], length: 0 };
    const extras = [];  // what plays after the talking, for the timeline
    for (const ins of (p.inserts || []).filter(x => !x.off)) {
      const r = await this.insert(ins, cache, prof, fps);
      if (r.length) extras.push({ name: ins.name || 'Insert', at: +(total + mont.length).toFixed(3), len: +r.length.toFixed(3) });
      mont.files.push(...r.files); mont.length += r.length;
    }
    list.push(...mont.files);
    const T = total;                // music bed and cues stop where the talking ends
    const card = endCardLength(p);
    if (card) list.push(await this.endCard(cache, prof, fps, card));
    const D = total + mont.length + card;
    if (card) extras.push({ name: 'Fundraiser end card', at: +(total + mont.length).toFixed(3), len: card });

    const work = path.join(this.dir, '.iapyx', 'work');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'list.txt'), list.map(f => `file '${f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n') + '\n');

    this.onProgress({ stage: 'Adding music and finishing', pct: 0.86 });
    const args = ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt'];
    const mm = p.musicMix;
    const tracks = (p.music || []).filter(m => !m.skip && fs.existsSync(abs(this.dir, m.src)));
    const fc = [];
    const cues = cuePlacements(p, T).filter(c => fs.existsSync(abs(this.dir, c.track)));
    if (cues.length && mm.volume > 0) {
      // the score: each cue is its own slice of a song, placed, levelled and faded
      cues.forEach(c => args.push('-ss', String(c.trackIn), '-t', (c.end - c.at + 0.05).toFixed(3), '-i', abs(this.dir, c.track)));
      cues.forEach((c, i) => {
        const L = c.end - c.at, ms = Math.round(c.at * 1000);
        const fi = Math.min(c.fadeIn || 0, L / 2), fo = Math.min(c.fadeOut || 0, L / 2);
        fc.push(`[${i + 1}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${L.toFixed(3)},asetpts=N/SR/TB,volume=${((c.level || 100) / 100).toFixed(3)}` +
          (fi ? `,afade=t=in:st=0:d=${fi}` : '') + (fo ? `,afade=t=out:st=${Math.max(0, L - fo).toFixed(3)}:d=${fo}` : '') + `,adelay=${ms}|${ms}[c${i}]`);
      });
      const vol = (mm.volume / 100).toFixed(3);
      const mutes = (mm.mute || []).filter(r => r.end > r.start).map(r => `between(t,${(+r.start).toFixed(2)},${(+r.end).toFixed(2)})`);
      const muteExpr = mutes.length ? `,volume='if(${mutes.join('+')},0,1)':eval=frame` : '';
      fc.push(`${cues.map((_, i) => `[c${i}]`).join('')}amix=inputs=${cues.length}:normalize=0:duration=longest,apad,atrim=0:${T.toFixed(3)},volume=${vol}${muteExpr},apad,atrim=0:${D.toFixed(3)}[music]`);
      fc.push('[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[voice][key]');
      if (mm.duck) fc.push('[music][key]sidechaincompress=threshold=0.03:ratio=6:attack=30:release=600[bed]');
      else fc.push('[key]anullsink', '[music]anull[bed]');
      fc.push('[voice][bed]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]');
    } else if (tracks.length && mm.volume > 0) {
      // repeat the playlist until it covers the whole video
      const seq = [];
      let L = 0;
      while (L < T && seq.length < 200) for (const t of tracks) { seq.push(t); L += t.duration || T; }
      seq.forEach(t => args.push('-i', abs(this.dir, t.src)));
      seq.forEach((_, i) => fc.push(`[${i + 1}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[m${i}]`));
      const vol = (mm.volume / 100).toFixed(3);
      const mutes = (mm.mute || []).filter(r => r.end > r.start).map(r => `between(t,${(+r.start).toFixed(2)},${(+r.end).toFixed(2)})`);
      const muteExpr = mutes.length ? `,volume='if(${mutes.join('+')},0,1)':eval=frame` : '';
      const fi = Math.max(0, +mm.fadeIn || 0), fo = Math.max(0, +mm.fadeOut || 0);
      fc.push(`${seq.map((_, i) => `[m${i}]`).join('')}concat=n=${seq.length}:v=0:a=1,atrim=0:${T.toFixed(3)},asetpts=N/SR/TB,volume=${vol}${muteExpr}` +
        (fi ? `,afade=t=in:st=0:d=${fi}` : '') + (fo ? `,afade=t=out:st=${Math.max(0, T - fo).toFixed(3)}:d=${fo}` : '') + `,apad,atrim=0:${D.toFixed(3)}[music]`);
      fc.push('[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[voice][key]');
      if (mm.duck) fc.push('[music][key]sidechaincompress=threshold=0.03:ratio=6:attack=30:release=600[bed]');
      else fc.push('[key]anullsink', '[music]anull[bed]');
      fc.push('[voice][bed]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]');
    } else {
      fc.push('[0:a]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]');
    }
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const tmp = outFile.replace(/\.mp4$/i, '') + '.part.mp4';
    args.push('-filter_complex', fc.join(';'), '-map', '0:v', '-map', '[a]', '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', kind === 'preview' ? '160k' : '320k', '-movflags', '+faststart', tmp);
    await this.ff(args, work, D, f => this.onProgress({ stage: 'Adding music and finishing', pct: 0.86 + f * 0.14 }));
    fs.renameSync(tmp, outFile);
    this.onProgress({ stage: 'Done', pct: 1 });
    return { file: outFile, duration: D, talk: total, extras };
  }

  // An insert: a run of photos and/or clips shown full screen, each for a while, over
  // one song (cut into matching slices, so it plays continuously). Photos get a slow
  // push-in. Without a song it's silent apart from the music bed... which has ended,
  // so a clip's own sound is used instead.
  async insert(ins, cache, prof, fps) {
    const items = (ins.items || []).filter(f => fs.existsSync(f));
    if (!items.length) return { files: [], length: 0 };
    const song = ins.song && abs(this.dir, ins.song);
    if (song && !fs.existsSync(song)) throw new Error(`Song not found: ${song}`);
    const fpsN = eval(String(fps)), W = prof.width, H = prof.height;
    const songIn = Math.max(0, +ins.songIn || 0);
    let per = Math.max(1, +ins.per || 3);
    if (song && ins.fit !== false) {
      // spread the items over the rest of the song
      const sd = (await media.probe(song)).duration || 0;
      if (sd - songIn > items.length) per = Math.max(1.5, Math.min(12, (sd - songIn) / items.length));
    }
    const frames = Math.max(1, Math.round(per * fpsN)), L = frames / fpsN;
    const files = [];
    for (const [i, it] of items.entries()) {
      const st = fs.statSync(it);
      const photo = media.kindOf(it) === 'image';
      const last = i === items.length - 1;
      const key = hash({ v: 2, it, size: st.size, i, L, W, H, fps, crf: prof.crf, song: song || null, at: +(songIn + i * L).toFixed(3), last, n: items.length });
      const out = path.join(cache, 'ins-' + key + '.mkv');
      if (!fs.existsSync(out)) {
        this.onProgress({ stage: `${ins.name || 'Insert'}: ${i + 1} of ${items.length}`, pct: 0.85 });
        let vf;
        const args = ['-y'];
        if (photo) {
          const fit = await fitFilter(it, W * 2, H * 2);
          // slow push-in, alternating direction so it doesn't feel mechanical
          const z = i % 2 ? `1.08-0.08*on/${frames}` : `1+0.08*on/${frames}`;
          vf = `${fit},setsar=1,zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${W}x${H}:fps=${fps},format=yuv420p`;
          args.push('-i', it);
        } else {
          vf = `${await fitFilter(it, W, H)},setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=${L.toFixed(3)},format=yuv420p`;
          args.push('-t', L.toFixed(4), '-i', it);
        }
        const own = !photo && !song && (await media.probe(it)).hasAudio;
        if (song) args.push('-ss', (songIn + i * L).toFixed(4), '-t', L.toFixed(4), '-i', song);
        else if (!own) args.push('-f', 'lavfi', '-t', L.toFixed(4), '-i', 'anullsrc=r=48000:cl=stereo');
        const fadeIn = i === 0 ? ',afade=t=in:st=0:d=1' : '', fadeOut = last ? `,afade=t=out:st=${Math.max(0, L - Math.min(3, L)).toFixed(3)}:d=${Math.min(3, L).toFixed(3)}` : '';
        args.push('-filter_complex', `[0:v]${vf}[v];[${own ? 0 : 1}:a]aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=0:${L.toFixed(4)}${fadeIn}${fadeOut}[a]`,
          '-map', '[v]', '-map', '[a]', '-frames:v', String(frames), '-c:v', 'libx264', '-preset', prof.preset, '-crf', String(prof.crf), '-g', '60', '-c:a', 'pcm_s16le', '-map_metadata', '-1', 'ins.tmp.mkv');
        await this.ff(args, cache, L);
        fs.renameSync(path.join(cache, 'ins.tmp.mkv'), out);
      }
      files.push(out);
    }
    return { files, length: L * items.length };
  }

  // Fundraiser end card: dark background, title, note, short link and a QR code.
  async endCard(cache, prof, fps, D) {
    const f = this.p.fundraiser;
    const W = prof.width, H = prof.height;
    const key = hash({ v: 1, f: { t: f.title, n: f.note, u: f.url, q: f.showQr !== false }, W, H, fps, D, crf: prof.crf });
    const out = path.join(cache, 'card-' + key + '.mkv');
    if (fs.existsSync(out)) return out;
    fs.mkdirSync(path.join(cache, 'fonts'), { recursive: true });
    for (const x of fs.readdirSync(FONTS_DIR)) if (x.endsWith('.ttf')) fs.copyFileSync(path.join(FONTS_DIR, x), path.join(cache, 'fonts', x));
    const ass = new Ass(W, H);
    const S = ass.S;
    let qr = null;
    if (f.showQr !== false) {
      try { await require('qrcode').toFile(path.join(cache, 'qr-' + key + '.png'), f.url, { width: Math.round(S * 0.42), margin: 2 }); qr = 'qr-' + key + '.png'; } catch { qr = null; }
    }
    const portrait = H > W;
    const side = qr && !portrait;
    const x = side ? W * 0.08 : W / 2, an = side ? 4 : 5;
    const y0 = side ? H * 0.36 : (qr ? H * 0.2 : H * 0.38);
    ass.text({ text: f.title || 'Support the fundraiser', start: 0, end: D, x, y: y0, an, size: 0.075, fade: 0.6 });
    if (f.note) ass.text({ text: f.note, start: 0.3, end: D, x, y: y0 + S * 0.1, an, size: 0.038, font: 'Space Grotesk Medium', bold: false, fg: '#c9d3e0', fade: 0.6 });
    ass.text({ text: shortUrl(f.url), start: 0.5, end: D, x, y: side ? H * 0.66 : (qr ? H * 0.82 : H * 0.6), an, size: 0.034, font: 'Space Grotesk Medium', bold: false, fg: '#8fb3e0', fade: 0.6 });
    fs.writeFileSync(path.join(cache, 'card-' + key + '.ass'), ass.toString());
    const inputs = ['-f', 'lavfi', '-i', `color=c=0x0a0c0e:s=${W}x${H}:r=${fps}:d=${D}`, '-f', 'lavfi', '-t', String(D), '-i', 'anullsrc=r=48000:cl=stereo'];
    let vf = '[0:v]null[t0]';
    if (qr) {
      inputs.push('-loop', '1', '-t', String(D), '-i', qr);
      vf += `;[2:v]format=rgba,fade=t=in:st=0.6:d=0.6:alpha=1[q];[t0][q]overlay=${side ? 'W*0.92-w' : '(W-w)/2'}:${side ? '(H-h)/2' : '(H-h)/2+H*0.04'}:shortest=1[t1]`;
    } else vf += ';[t0]null[t1]';
    vf += `;[t1]subtitles=f=card-${key}.ass:fontsdir=fonts,fade=t=in:st=0:d=0.5,fade=t=out:st=${D - 0.8}:d=0.8,format=yuv420p[v]`;
    await this.ff(['-y', ...inputs, '-filter_complex', vf, '-map', '[v]', '-map', '1:a', '-t', String(D),
      '-c:v', 'libx264', '-preset', prof.preset, '-crf', String(prof.crf), '-g', '60', '-c:a', 'pcm_s16le', 'card-' + key + '.tmp.mkv'], cache);
    fs.renameSync(path.join(cache, 'card-' + key + '.tmp.mkv'), out);
    return out;
  }
}

// One graded still for the Color page.
async function gradeStill(dir, project, { clip, time }, g, out) {
  const c = project.clips.find(x => x.id === clip) || project.clips[0];
  if (!c) throw new Error('Add footage first.');
  const cache = path.join(dir, '.iapyx', 'stills');
  fs.mkdirSync(cache, { recursive: true });
  g = grade.normalize(g);
  let lutName = null;
  if (g.lut && fs.existsSync(g.lut)) { lutName = 'lut-' + hash(g.lut) + '.cube'; fs.copyFileSync(g.lut, path.join(cache, lutName)); }
  const vf = ['scale=-2:540', grade.filter(g, { lutName })].filter(Boolean).join(',');
  await media.ffmpeg(['-y', '-ss', String(time || 0), '-i', c.src, '-frames:v', '1', '-vf', vf, '-q:v', '3', out], { cwd: cache });
  return out;
}

module.exports = { Builder, PROFILES, gradeStill, endCardLength, pieces };
