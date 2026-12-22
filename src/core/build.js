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
const { matchFor } = require('./colormatch');

const PROFILES = {
  'YouTube 1080p': { width: 1920, height: 1080, crf: 18, preset: 'medium' },
  'YouTube 4K': { width: 3840, height: 2160, crf: 18, preset: 'medium' },
  'Vertical 1080x1920 (Shorts, TikTok, Reels)': { width: 1080, height: 1920, crf: 18, preset: 'medium' }
};
const PREVIEW = { width: 1280, height: 720, crf: 24, preset: 'veryfast' };
const FONTS_DIR = path.join(__dirname, '..', '..', 'assets', 'fonts').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);

// Video encoder: the GPU (NVIDIA NVENC) when there is one, it's many times faster than
// x264 on the CPU at 4K; otherwise x264. Checked once with a tiny test encode.
let gpuOk = null;
async function gpuEncoder() {
  if (gpuOk === null) {
    if (process.env.IAPYX_NO_GPU) gpuOk = false;
    else {
      try { await media.ffmpeg(['-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.2', '-c:v', 'h264_nvenc', '-f', 'null', '-']); gpuOk = true; }
      catch { gpuOk = false; }
    }
  }
  return gpuOk;
}
async function videoEnc(prof) {
  if (await gpuEncoder()) return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(prof.crf + 1), '-b:v', '0', '-maxrate', prof.width > 2000 ? '120M' : '40M', '-bufsize', prof.width > 2000 ? '240M' : '80M', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '60'];
  return ['-c:v', 'libx264', '-preset', prof.preset, '-crf', String(prof.crf), '-g', '60'];
}

// Decode camera files on the GPU too (NVDEC) when it can read them; tested once per file.
const hwCache = new Map();
async function hwDecode(src) {
  if (!gpuOk || process.env.IAPYX_NO_GPU) return false;
  if (!hwCache.has(src)) {
    let ok = false;
    try {
      const { err } = await media.ffmpeg(['-v', 'warning', '-hwaccel', 'cuda', '-i', src, '-frames:v', '3', '-f', 'null', '-']);
      ok = !/fail|error|not supported|unsupported/i.test(err);
    } catch { ok = false; }
    hwCache.set(src, ok);
  }
  return hwCache.get(src);
}
// GPU decode is OFF: it dropped the camera files' full-range flag, so graded shots came out
// dark and flat. Kept for a later, verified fix (IAPYX_GPU_DECODE=1 to try it).
const hwIn = async src => (process.env.IAPYX_GPU_DECODE && await hwDecode(src) ? ['-hwaccel', 'cuda'] : []);
// several pieces are built at once: one ffmpeg can't keep a big CPU and GPU busy
const POOL = Math.max(2, Math.min(6, Math.floor(require('os').cpus().length / 4)));
async function runPool(tasks, n) {
  let next = 0;
  const worker = async () => { while (next < tasks.length) { const t = tasks[next++]; await t(); } };
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
}

const hash = o => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 16);
const shortUrl = u => { try { const x = new URL(u); return (x.host + x.pathname).replace(/^www\./, '').replace(/\/$/, ''); } catch { return u; } };
const abs = (dir, p) => (path.isAbsolute(p) ? p : path.join(dir, p));

function profileFor(p, kind) {
  const fin = PROFILES[p.render.profile] || PROFILES['YouTube 1080p'];
  if (kind !== 'preview') return fin;
  return fin.height > fin.width ? { ...PREVIEW, width: 720, height: 1280 } : PREVIEW;
}

// An insert's pictures and clips: plain paths, or {path, rot, fit}.
function insertItems(ins) {
  return (ins.items || []).map(x => (typeof x === 'string' ? { path: x } : x)).filter(x => x && x.path);
}
// Where a song is at the end of the talking, if the score is playing it then.
// The talking part's length as rendered: every piece is cut on its part's frame grid,
// so this can differ from the plain segment sum by a few frames over a long video.
function talkLength(p, fps) {
  const fr = fpsNum(fps).reduce((a, b) => a / b);
  let n = 0;
  for (const s of p.segments) {
    const snap = t => s.in + Math.round((t - s.in) * fr) / fr;
    for (const pc of pieces(s, p.broll || [])) { const L = snap(pc.b) - snap(pc.a); if (L >= 0.5 / fr) n += L; }
  }
  return n;
}

function songPosAtEnd(p, src) {
  const T = talkLength(p, fpsOf(p.clips));
  const c = cuePlacements(p, T).filter(c => c.track === src && c.end >= T - 1.5).pop();
  return c ? c.trackIn + (T - c.at) : null;
}

function endCardLength(p) { const f = p.fundraiser || {}; return f.enabled && f.url ? Math.max(3, +f.duration || 8) : 0; }

// Split a segment (source time a..b of one talking-head clip) into pieces: plain
// talking head, or b-roll over the talking-head audio. Audio only fades at the
// segment's own edges (jump cuts), so b-roll cutaways don't dip the voice.
function pieces(s, broll) {
  // his own clips (e.g. a screen recording) win: other b-roll touching them is left out
  const own = broll.filter(b => b.custom);
  broll = broll.filter(b => b.custom || !own.some(o => o.clip === b.clip && b.t < o.t + o.dur && b.t + b.dur > o.t));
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
// mode 'whole' shows all of it, with black bars; 'fill' (default) fills the frame.
const shapeCache = new Map();
async function fitFilter(src, W, H, mode = 'fill') {
  if (mode === 'soft') {
    if (!shapeCache.has(src)) { const i = await media.probe(src); shapeCache.set(src, i.width && i.height ? i.width / i.height : W / H); }
    mode = Math.abs(Math.log(shapeCache.get(src) / (W / H))) < 0.12 ? 'fill' : 'blur';
  }
  if (mode === 'blur') {
    const w4 = Math.round(W / 8) * 2, h4 = Math.round(H / 8) * 2;
    return `split=2[bg][fg];[bg]scale=${w4}:${h4}:force_original_aspect_ratio=increase,crop=${w4}:${h4},boxblur=8:2,scale=${W}:${H},eq=brightness=-0.08[bb];` +
      `[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff];[bb][ff]overlay=(W-w)/2:(H-h)/2`;
  }
  if (mode === 'whole') return `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`;
  if (!shapeCache.has(src)) { const i = await media.probe(src); shapeCache.set(src, i.width && i.height ? i.width / i.height : W / H); }
  const r = shapeCache.get(src), R = W / H;
  if (Math.abs(Math.log(r / R)) < 0.35) return `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
  const w4 = Math.round(W / 8) * 2, h4 = Math.round(H / 8) * 2;
  return `split=2[bg][fg];[bg]scale=${w4}:${h4}:force_original_aspect_ratio=increase,crop=${w4}:${h4},boxblur=8:2,scale=${W}:${H},eq=brightness=-0.08[bb];` +
    `[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease[ff];[bb][ff]overlay=(W-w)/2:(H-h)/2`;
}

// does this file use full-range levels? (decides how log code values are read)
const rangeCache = new Map();
async function fullRange(src) {
  if (!rangeCache.has(src)) { try { rangeCache.set(src, !!(await media.probe(src)).fullRange); } catch { rangeCache.set(src, false); } }
  return rangeCache.get(src);
}
const withRange = async (g, src) => (g && g.log ? { ...g, full: await fullRange(src) } : g);

// Move a finished temp file into place. Windows can briefly hold a file open (virus
// scan, indexer, a player), so retry for a few seconds instead of failing the build.
const fpsNum = f => (/^\d+(\/\d+)?$/.test(String(f)) ? String(f) : '30').split('/').map(Number);

function moveInto(tmp, dst) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, dst); return; } catch (e) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(e.code) || i >= 40) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
}

// One build at a time per project: two renders writing the same cached pieces fight
// over the files. The lock holds the process id, so a lock left by a crash is ignored.
function lockBuild(dir, kind) {
  const file = path.join(dir, '.iapyx', 'build.lock');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    let alive = false;
    if (o.pid && o.pid !== process.pid) { try { process.kill(o.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
    if (alive) throw Object.assign(new Error(`Another ${o.kind === 'final' ? 'render' : 'preview build'} is already running for this project (started ${new Date(o.at).toLocaleTimeString()}). Wait for it to finish, then try again.`), { busy: true });
  } catch (e) { if (e.busy) throw e; }
  const me = JSON.stringify({ pid: process.pid, kind, at: Date.now() });
  fs.writeFileSync(file, me);
  return () => { try { if (fs.readFileSync(file, 'utf8') === me) fs.unlinkSync(file); } catch { /* gone */ } };
}

class Builder {
  constructor(dir, project, { onProgress } = {}) {
    this.dir = dir; this.p = project;
    this.onProgress = onProgress || (() => {});
    this.proc = null; this.cancelled = false;
  }
  cancel() { this.cancelled = true; for (const pr of this.procs || []) { try { pr.kill(); } catch { /* gone */ } } }
  ff(args, cwd, total, sub) {
    if (this.cancelled) throw new Error('Cancelled');
    this.procs = this.procs || new Set();
    let me = null;
    return media.ffmpeg(args, { cwd, onSpawn: pr => { me = pr; this.proc = pr; this.procs.add(pr); }, onStderr: s => sub && media.progress(s, total, sub) })
      .finally(() => me && this.procs.delete(me));
  }

  // kind: 'preview' or 'final'
  async build(kind, outFile) {
    const unlock = lockBuild(this.dir, kind);
    try { return await this._build(kind, outFile); } finally { unlock(); }
  }

  async _build(kind, outFile) {
    await gpuEncoder();
    const p = this.p;
    if (!p.segments.length) throw new Error('Nothing to build yet. Add footage and press "Put it together" first.');
    const prof = profileFor(p, kind);
    const fps = fpsOf(p.clips);
    const cache = path.join(this.dir, '.iapyx', 'segments');
    fs.mkdirSync(cache, { recursive: true });
    const W = prof.width, H = prof.height;

    const total = talkLength(p, fps);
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
    // b-roll keeps its own natural look (it's from other cameras and phones)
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
    const firstIns = (p.inserts || []).find(x => !x.off && insertItems(x).length);
    const endFade = !!(firstIns && (firstIns.gap == null || +firstIns.gap > 0));
    const jobs = [];  // pieces that aren't cached yet, built after the walk
    for (let i = 0; i < p.segments.length; i++) {
      const s = p.segments[i];
      const clip = p.clips.find(c => c.id === s.clip);
      if (!clip) throw new Error(`Part ${i + 1} of the edit points to a clip that is no longer in the footage folder.`);
      if (!fs.existsSync(clip.src)) throw new Error(`Footage not found: ${clip.src}. Is the drive plugged in?`);
      const label = `${kind === 'preview' ? 'Preview' : 'Render'}: part ${i + 1} of ${p.segments.length}`;
      // Every piece is a whole number of frames, cut on one frame grid per part. Otherwise
      // each video piece is rounded to frames on its own while its sound isn't, and the
      // join leaves a few ms of silence or a jump in the voice (and the picture drifts).
      const fr = fpsNum(fps).reduce((a, b) => a / b);
      const snap = t => s.in + Math.round((t - s.in) * fr) / fr;
      for (const pc0 of pieces(s, p.broll || [])) {
        const pc = { ...pc0, a: snap(pc0.a), b: snap(pc0.b) };
        if (pc.b - pc.a < 0.5 / fr) continue;
        const L = pc.b - pc.a;
        const br = pc.broll;
        if (br && !fs.existsSync(br.src)) throw new Error(`B-roll clip not found: ${br.src}. Is the drive plugged in?`);
        const bIn = br ? br.srcIn + (pc.a - br.t) : 0;
        // side angle: the same moment from the second camera (picture only)
        const sf = !br && s.angle === 'side' ? sideFor(p, s.clip, pc.a, pc.b) : null;
        if (sf && !fs.existsSync(sf.clip.src)) throw new Error(`Side camera clip not found: ${sf.clip.src}. Is the drive plugged in?`);
        const sIn = sf ? Math.max(0, pc.a + sf.offset) : 0;
        // matched to the main camera (Color page): its curves first, then the main camera's look
        const mf = sf ? matchFor(this.dir, p, s.clip, (pc.a + pc.b) / 2) : null;
        const mName = mf ? 'match-' + path.basename(mf) : null;
        if (mf && !fs.existsSync(path.join(cache, mName))) fs.copyFileSync(mf, path.join(cache, mName));
        // layer 4 touches: punch-in zoom on the talking head, and how the part comes in
        const fx = normFx(s.fx) || {};
        const nextFx = normFx((p.segments[i + 1] || {}).fx) || {};
        const zoom = !br && fx.zoom ? 1 + fx.zoom / 100 : 0;
        const vIn = pc.fadeIn && fx.tin ? fx.tin : null;
        const vOut = pc.fadeOut && (nextFx.tin === 'dip' || (i === p.segments.length - 1 && endFade));
        const key = hash({ v: 5, enc: gpuOk, zoom, vIn, vOut, src: clip.src, size: clip.size, a: pc.a, b: pc.b, fi: pc.fadeIn, fo: pc.fadeOut, g, lutStamp, W, H, crf: prof.crf, preset: prof.preset, fps,
          br: br ? { src: br.src, at: +bIn.toFixed(3), fit: br.fit || 'fill', natural: 1 } : null, side: sf ? { src: sf.clip.src, at: +sIn.toFixed(3), g: mName ? null : p.gradeSide ? gS : null, m: mName } : null });
        const seg = path.join(cache, key + '.mkv');
        if (!fs.existsSync(seg)) jobs.push({ L, run: async report => {
          const fit = br ? await fitFilter(br.src, W, H, br.fit) : sf ? await fitFilter(sf.clip.src, W, H) : `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
          const zf = zoom ? `scale=${Math.round(W * zoom / 2) * 2}:${Math.round(H * zoom / 2) * 2},crop=${W}:${H}` : null;
          const td = Math.min(vIn === 'fade' ? 0.5 : 0.3, L / 3);
          const tf = vIn === 'flash' ? `fade=t=in:st=0:d=${td.toFixed(3)}:color=white` : vIn ? `fade=t=in:st=0:d=${td.toFixed(3)}` : null;
          const of = vOut ? `fade=t=out:st=${Math.max(0, L - Math.min(0.3, L / 3)).toFixed(3)}:d=${Math.min(0.3, L / 3).toFixed(3)}` : null;
          const vf = [fit, zf, 'setsar=1', `fps=${fps}`, br ? null : mName ? [`lut3d=file=${mName}`, grade.filter(g, { lutName, logName: grade.ensureLog(await withRange(g, sf.clip.src), cache) })].filter(Boolean).join(',') : grade.filter(sf ? gS : g, { lutName: sf ? lutS : lutName, logName: grade.ensureLog(await withRange(sf ? gS : g, sf ? sf.clip.src : clip.src), cache) }), tf, of, 'format=yuv420p'].filter(Boolean).join(',');
          const fade = Math.min(0.025, L / 4);
          const af = ['aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo', pc.fadeIn && `afade=t=in:st=0:d=${fade}`, pc.fadeOut && `afade=t=out:st=${Math.max(0, L - fade).toFixed(3)}:d=${fade}`, 'apad'].filter(Boolean).join(',');
          const args = ['-y'];
          const still = br && (br.photo || /\.(jpe?g|png|webp|bmp|tiff?)$/i.test(br.src));
          if (still) args.push('-loop', '1', '-framerate', String(fps), '-t', String(L), '-i', br.src);
          else if (br) args.push('-ss', bIn.toFixed(3), '-t', String(L), '-i', br.src);
          else if (sf) args.push(...(await hwIn(sf.clip.src)), '-ss', sIn.toFixed(3), '-t', String(L), '-i', sf.clip.src);
          args.push(...(br || sf ? [] : await hwIn(clip.src)), '-ss', String(pc.a), '-t', String(L), '-i', clip.src);
          const ai = br || sf ? 1 : 0;
          if (!clip.hasAudio) args.push('-f', 'lavfi', '-t', String(L), '-i', 'anullsrc=r=48000:cl=stereo');
          // tpad holds the last frame if a b-roll clip is a little shorter than its slot
          args.push('-map', '0:v:0', '-map', clip.hasAudio ? `${ai}:a:0` : `${ai + 1}:a:0`, '-vf', vf + (br || sf ? `,tpad=stop_mode=clone:stop_duration=${L.toFixed(3)}` : ''), '-af', af,
            '-t', String(L), ...(await videoEnc(prof)),
            '-c:a', 'pcm_s16le', '-map_metadata', '-1', key + '.tmp.mkv');
          await this.ff(args, cache, L, report);
          moveInto(path.join(cache, key + '.tmp.mkv'), seg);
        }, label });
        list.push(seg);
      }
    }
    // build the missing pieces, several at a time
    {
      const prog = new Map();
      const tell = stage => this.onProgress({ stage, pct: Math.min(1, [...prog.values()].reduce((a, b) => a + b, 0) / (total || 1)) * 0.85 });
      done = total - jobs.reduce((a, j) => a + j.L, 0);
      prog.set('cached', done);
      await runPool(jobs.map((j, k) => async () => {
        tell(j.label);
        await j.run(f => { prog.set(k, f * j.L); tell(j.label); });
        prog.set(k, j.L); tell(j.label);
      }), POOL);
      done = total;
    }

    // layer 3 inserts after the talking (e.g. photos over a song), each with its own song
    const mont = { files: [], length: 0 };
    const extras = [];  // what plays after the talking, for the timeline
    const insSongs = [];
    for (const ins of (p.inserts || []).filter(x => !x.off)) {
      const r = await this.insert(ins, cache, prof, fps, total + mont.length);
      if (r.song) insSongs.push(r.song);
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
    // The voice is evened out gently (soft, slow compression) instead of by a loudness
    // normaliser riding the gain: that pulled loud words down several dB right after every
    // pause, and jumped the level where the song carries on after the talking.
    const VOICE = 'acompressor=threshold=0.089:ratio=2.5:attack=8:release=200:knee=3:detection=rms';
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
      fc.push('[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo,' + VOICE + ',asplit=2[voice][key]');
      if (mm.duck) fc.push('[music][key]sidechaincompress=threshold=0.03:ratio=6:attack=30:release=600[bed]');
      else fc.push('[key]anullsink', '[music]anull[bed]');
      fc.push('[voice][bed]amix=inputs=2:duration=first:normalize=0[a]');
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
      fc.push('[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo,' + VOICE + ',asplit=2[voice][key]');
      if (mm.duck) fc.push('[music][key]sidechaincompress=threshold=0.03:ratio=6:attack=30:release=600[bed]');
      else fc.push('[key]anullsink', '[music]anull[bed]');
      fc.push('[voice][bed]amix=inputs=2:duration=first:normalize=0[a]');
    } else {
      fc.push('[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo,' + VOICE + '[a]');
    }
    if (insSongs.length) {
      // each insert's song as one continuous track; one that carries on from the
      // talking starts at its level there and comes up over the black gap
      const last = fc.length - 1;
      fc[last] = fc[last].replace(/\[a\]$/, '[a0]');
      let n = args.filter(x => x === '-i').length;
      const labels = [];
      for (const [k, sg] of insSongs.entries()) {
        args.push('-ss', sg.in.toFixed(3), '-t', (sg.len + 0.05).toFixed(3), '-i', sg.src);
        const ms = Math.round(sg.at * 1000);
        // carrying on from the talking: start at exactly the level the song had there (no step)
        const cue = sg.fromTalk ? cuePlacements(p, T).filter(c => path.resolve(abs(this.dir, c.track)) === path.resolve(abs(this.dir, sg.src)) && c.end >= T - 1.5).pop() : null;
        const lv = sg.level.toFixed(3), from = sg.fromTalk ? Math.min(sg.level, (mm.volume / 100) * ((cue && cue.level) || 100) / 100).toFixed(3) : lv;
        const fo = Math.min(3, sg.len / 3);
        fc.push(`[${n}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${sg.len.toFixed(3)},asetpts=N/SR/TB,` +
          `volume='${from}+(${lv}-${from})*min(1,t/2.5)':eval=frame${sg.fromTalk ? '' : ',afade=t=in:st=0:d=1'},afade=t=out:st=${(sg.len - fo).toFixed(3)}:d=${fo.toFixed(3)},adelay=${ms}|${ms}[s${k}]`);
        labels.push(`[s${k}]`); n++;
      }
      fc.push(`[a0]${labels.join('')}amix=inputs=${labels.length + 1}:normalize=0:duration=first[a]`);
    }
    // Master: measure the finished mix once, then one fixed gain for the whole video
    // (-14 LUFS, YouTube's level) and a light, fast peak limiter.
    fc[fc.length - 1] = fc[fc.length - 1].replace(/\[a\]$/, '[mix]');
    this.onProgress({ stage: 'Measuring loudness', pct: 0.86 });
    const meas = await this.ff([...args, '-filter_complex', fc.join(';') + ';[mix]ebur128=framelog=quiet[m]', '-map', '[m]', '-f', 'null', '-'], work, D);
    const I = +((/I:\s+(-?[\d.]+) LUFS/.exec(String(meas && meas.err).split('Summary:').pop()) || [])[1]);
    const gain = Number.isFinite(I) ? Math.max(-10, Math.min(18, -14 - I)) : 0;
    fc.push(`[mix]volume=${gain.toFixed(2)}dB,alimiter=limit=0.84:attack=5:release=80:level=disabled,aresample=48000[a]`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const tmp = outFile.replace(/\.mp4$/i, '') + '.part.mp4';
    args.push('-filter_complex', fc.join(';'), '-map', '0:v', '-map', '[a]', '-c:v', 'copy',
      '-c:a', 'aac', '-b:a', kind === 'preview' ? '160k' : '320k', '-movflags', '+faststart', tmp);
    await this.ff(args, work, D, f => this.onProgress({ stage: 'Adding music and finishing', pct: 0.86 + f * 0.14 }));
    moveInto(tmp, outFile);
    this.onProgress({ stage: 'Done', pct: 1 });
    return { file: outFile, duration: D, talk: total, extras };
  }

  // An insert plays after the talking, full screen. Two kinds:
  //  slides: photos and/or clips, each held a while with one slow, smooth push-in,
  //          over one song that plays as a single continuous track (laid in the final
  //          mix, so there's no glitch where pictures change). Starts after a short
  //          black gap (the talking fades out into it) and fades up from black.
  //  card:   one picture with words on it (e.g. "In loving memory of ..."), held,
  //          faded in from and out to black.
  // Returns the video pieces (with silent audio, or a clip's own sound when there's no
  // song) and the song to lay under it.
  async insert(ins, cache, prof, fps, startAt) {
    const fpsN = eval(String(fps)), W = prof.width, H = prof.height;
    const items = insertItems(ins).filter(it => fs.existsSync(it.path));
    if (!items.length) return { files: [], length: 0 };
    const files = [];
    let length = 0;
    const silent = L => ['-f', 'lavfi', '-t', L.toFixed(4), '-i', 'anullsrc=r=48000:cl=stereo'];
    const piece = async (name, L, build) => {
      const out = path.join(cache, name + '.mkv');
      if (!fs.existsSync(out)) { await build(name + '.tmp.mkv'); moveInto(path.join(cache, name + '.tmp.mkv'), out); }
      files.push(out); length += L;
    };
    const enc = [...(await videoEnc(prof)), '-c:a', 'pcm_s16le', '-map_metadata', '-1'];
    const gap = Math.max(0, ins.gap == null ? 1 : +ins.gap);
    const blackPiece = async L => piece('black-' + hash({ W, H, fps, L, crf: prof.crf }), L, tmp => this.ff(['-y', '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${fps}:d=${L}`, ...silent(L),
      '-map', '0:v', '-map', '1:a', '-t', String(L), ...enc, tmp], cache));
    if (gap) await blackPiece(gap);

    if (ins.kind === 'card') {
      const it = items[0];
      const hold = Math.max(3, +ins.hold || 7);
      const src = await this.rotated(it, cache);
      const key = hash({ v: 2, enc: gpuOk, src, size: fs.statSync(src).size, W, H, fps, hold, t: ins.text || '', s: ins.sub || '', crf: prof.crf });
      await piece('card-' + key, hold, async tmp => {
        fs.mkdirSync(path.join(cache, 'fonts'), { recursive: true });
        for (const x of fs.readdirSync(FONTS_DIR)) if (x.endsWith('.ttf')) fs.copyFileSync(path.join(FONTS_DIR, x), path.join(cache, 'fonts', x));
        const ass = new Ass(W, H);
        if (ins.text) ass.text({ text: ins.text, start: 0.6, end: hold, x: W / 2, y: H * 0.79, an: 5, size: 0.068, fade: 0.8 });
        if (ins.sub) ass.text({ text: ins.sub, start: 1, end: hold, x: W / 2, y: H * 0.79 + ass.S * 0.095, an: 5, size: 0.044, font: 'Space Grotesk Medium', bold: false, fg: '#e8e8e8', fade: 0.8 });
        fs.writeFileSync(path.join(cache, 'card-' + key + '.ass'), ass.toString());
        const fit = await fitFilter(src, W, H, ins.fit || 'whole');
        // a soft dark band at the bottom keeps the words readable on any picture
        const vf = `[0:v]${fit},setsar=1,fps=${fps},drawbox=x=0:y=ih*0.62:w=iw:h=ih*0.38:color=black@0.45:t=fill,subtitles=f=card-${key}.ass:fontsdir=fonts,fade=t=in:st=0:d=1.2,fade=t=out:st=${(hold - 1.5).toFixed(2)}:d=1.5,format=yuv420p[v]`;
        await this.ff(['-y', '-loop', '1', '-framerate', String(fps), '-t', String(hold), '-i', src, ...silent(hold), '-filter_complex', vf, '-map', '[v]', '-map', '1:a', '-t', String(hold), ...enc, tmp], cache);
      });
      if (+ins.tail > 0) await blackPiece(+ins.tail);
      return { files, length, song: null };
    }

    const song = ins.song && abs(this.dir, ins.song);
    if (song && !fs.existsSync(song)) throw new Error(`Song not found: ${song}`);
    let songIn = Math.max(0, +ins.songIn || 0);
    if (song && ins.songFromTalk) { const c = songPosAtEnd(this.p, ins.song); if (c != null) songIn = c; }
    let per = Math.max(1, +ins.per || 3);
    let sd = 0;
    if (song) sd = (await media.probe(song)).duration || 0;
    if (song && ins.fit !== false && sd - songIn - gap > items.length) {
      // spread the pictures over the rest of the song: the last one ends with it
      per = Math.max(1.5, Math.min(15, (sd - songIn - gap) / items.length));
    }
    const frames = Math.max(1, Math.round(per * fpsN)), L = frames / fpsN;
    const zoom = ins.zoom == null ? 0.06 : Math.max(0, Math.min(0.3, +ins.zoom));
    for (const [i, it] of items.entries()) {
      const src = await this.rotated(it, cache);
      const photo = media.kindOf(src) === 'image';
      const first = i === 0, last = i === items.length - 1;
      const own = !photo && !song && (await media.probe(src)).hasAudio;
      const key = hash({ v: 4, enc: gpuOk, src, size: fs.statSync(src).size, i, L, W, H, fps, crf: prof.crf, zoom, first, last, own, fin: ins.fadeIn !== false, fout: ins.fadeOut !== false, fit: it.fit || ins.itemFit || 'soft' });
      this.onProgress({ stage: `${ins.name || 'Insert'}: ${i + 1} of ${items.length}`, pct: 0.85 });
      await piece('ins-' + key, L, async tmp => {
        // fit at twice the size, then one constant push-in, scaled down every frame
        // (smooth, unlike zoompan's whole-pixel steps)
        // fit at 1.5x, push in with sub-pixel precision (perspective + cubic), then scale
        // down: a perfectly smooth, constant zoom at the video's own frame rate
        const K = 1.5, FW = Math.round(W * K / 2) * 2, FH = Math.round(H * K / 2) * 2;
        const fit = await fitFilter(src, FW, FH, it.fit || ins.itemFit || 'soft');
        const d = a => `${a}*(1-1/(1+${zoom}*on/${frames}))/2`;
        const persp = zoom ? `perspective=x0='${d('W')}':y0='${d('H')}':x1='W-${d('W')}':y1='${d('H')}':x2='${d('W')}':y2='H-${d('H')}':x3='W-${d('W')}':y3='H-${d('H')}':interpolation=cubic:eval=frame` : null;
        const fades = [first && ins.fadeIn !== false ? 'fade=t=in:st=0:d=1' : null, last && ins.fadeOut !== false ? `fade=t=out:st=${Math.max(0, L - 2).toFixed(3)}:d=${Math.min(2, L).toFixed(3)}` : null].filter(Boolean);
        const vf = [fit, 'setsar=1', `fps=${fps}`, photo ? null : `tpad=stop_mode=clone:stop_duration=${L.toFixed(3)}`, persp, `scale=${W}:${H}:flags=area`, ...fades, 'format=yuv420p'].filter(Boolean).join(',');
        const args = ['-y'];
        if (photo) args.push('-loop', '1', '-framerate', String(fps), '-t', L.toFixed(4), '-i', src);
        else args.push('-t', L.toFixed(4), '-i', src);
        if (!own) args.push(...silent(L));
        args.push('-filter_complex', `[0:v]${vf}[v];[${own ? 0 : 1}:a]aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,apad,atrim=0:${L.toFixed(4)}[a]`,
          '-map', '[v]', '-map', '[a]', '-frames:v', String(frames), ...enc, tmp);
        await this.ff(args, cache, L);
      });
    }
    // the song starts under the black gap and runs to the end of the last picture
    const songLen = length;
    return { files, length, song: song ? { src: song, at: startAt, in: Math.max(0, songIn), len: songLen, fromTalk: !!ins.songFromTalk, level: ins.level == null ? 0.8 : +ins.level } : null };
  }

  // a picture turned upright (rot = 90, 180 or 270 degrees clockwise), cached
  async rotated(it, cache) {
    const r = ((+it.rot || 0) % 360 + 360) % 360;
    if (!r) return it.path;
    const ext = media.kindOf(it.path) === 'image' ? '.jpg' : '.mp4';
    const out = path.join(cache, 'rot-' + hash({ p: it.path, s: fs.statSync(it.path).size, r }) + ext);
    if (!fs.existsSync(out)) {
      const vf = r === 90 ? 'transpose=1' : r === 270 ? 'transpose=2' : 'hflip,vflip';
      await this.ff(['-y', '-i', it.path, '-vf', vf, ...(ext === '.jpg' ? ['-q:v', '2', '-frames:v', '1'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-c:a', 'copy']), path.basename(out) + '.tmp' + ext], cache);
      moveInto(path.join(cache, path.basename(out) + '.tmp' + ext), out);
    }
    return out;
  }

  // Fundraiser end card: dark background, title, note, short link and a QR code.
  async endCard(cache, prof, fps, D) {
    const f = this.p.fundraiser;
    const W = prof.width, H = prof.height;
    const key = hash({ v: 1, enc: gpuOk, f: { t: f.title, n: f.note, u: f.url, q: f.showQr !== false }, W, H, fps, D, crf: prof.crf });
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
      ...(await videoEnc(prof)), '-c:a', 'pcm_s16le', 'card-' + key + '.tmp.mkv'], cache);
    moveInto(path.join(cache, 'card-' + key + '.tmp.mkv'), out);
    return out;
  }
}

// One graded still for the Color page.
async function gradeStill(dir, project, { clip, time, match }, g, out) {
  const c = project.clips.find(x => x.id === clip) || project.clips[0];
  if (!c) throw new Error('Add footage first.');
  const cache = path.join(dir, '.iapyx', 'stills');
  fs.mkdirSync(cache, { recursive: true });
  g = grade.normalize(g);
  let lutName = null;
  if (g.lut && fs.existsSync(g.lut)) { lutName = 'lut-' + hash(g.lut) + '.cube'; fs.copyFileSync(g.lut, path.join(cache, lutName)); }
  let mName = null;
  if (match && fs.existsSync(match)) { mName = 'match-' + path.basename(match); fs.copyFileSync(match, path.join(cache, mName)); }
  const vf = ['scale=-2:540', mName && `lut3d=file=${mName}`, grade.filter(g, { lutName, logName: grade.ensureLog(await withRange(g, c.src), cache) })].filter(Boolean).join(',');
  await media.ffmpeg(['-y', '-ss', String(time || 0), '-i', c.src, '-frames:v', '1', '-vf', vf, '-q:v', '3', out], { cwd: cache });
  return out;
}

module.exports = { Builder, PROFILES, gradeStill, endCardLength, pieces, insertItems, songPosAtEnd, fitFilter };
