// Footage index: every video and photo in your footage folders, described by Claude from a few
// still frames, so clips that match what you're saying can be found later.
//
// The index is app-wide (all projects share it) and lives in the app's data folder:
//   footage-index.json        one entry per clip: path, size, length, date, description, tags
//   footage-index/thumbs/     one small frame per clip, for the app to show
// A clip is described once. Changed or new files are picked up on the next run;
// footage is only read, never touched.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const media = require('./media');
const claude = require('./claude');

// Claude runs through Claude Code on your subscription, so nothing is billed per clip,
// but thousands of clips add up against the plan's usage limits. So: several clips per
// request (BATCH), one request at a time, and at most PER_RUN clips each time you press
// Describe. Hitting the usage limit stops the run cleanly; the next run picks up there.
const FRAMES = [0.12, 0.38, 0.62, 0.88];
const FRAME_W = 512;
const BATCH = 6, PER_RUN = 300;

const keyOf = p => path.resolve(p).toLowerCase();
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

class Library {
  constructor(dataDir) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'footage-index.json');
    this.thumbs = path.join(dataDir, 'footage-index', 'thumbs');
    this.data = null;
  }
  load() {
    if (this.data) return this.data;
    try { this.data = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.data = { version: 1, clips: {} }; }
    return this.data;
  }
  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }

  // Find every video under the roots. A clip that also exists in a later root (the
  // archive mirror) with the same name and size is listed once, from the first root.
  scan(roots, { exclude = [], minSize = 200e3 } = {}) {
    const d = this.load();
    const seen = new Map();
    const found = [];
    for (const r of roots) {
      if (!r || !fs.existsSync(r)) continue;
      for (const f of media.walk(r, 200000)) {
        const kind = media.kindOf(f);
        if (kind !== 'video' && kind !== 'image') continue;
        if (kind === 'image' && /\.(heic)$/i.test(f)) continue;  // ffmpeg can't read iPhone HEIC photos
        if (exclude.some(x => keyOf(f).startsWith(keyOf(x) + path.sep) || keyOf(f) === keyOf(x))) continue;
        let st; try { st = fs.statSync(f); } catch { continue; }
        if (st.size < (kind === 'image' ? Math.min(minSize, 50e3) : minSize)) continue; // skip tiny accidental clips and icons
        const dup = path.basename(f).toLowerCase() + ':' + st.size;
        if (seen.has(dup)) continue;
        seen.set(dup, f);
        found.push({ path: f, size: st.size, mtime: st.mtimeMs, root: r, kind });
      }
    }
    const keys = new Set(found.map(x => keyOf(x.path)));
    for (const k of Object.keys(d.clips)) if (!keys.has(k)) d.clips[k].missing = true; else delete d.clips[k].missing;
    for (const x of found) {
      const k = keyOf(x.path), old = d.clips[k];
      if (!old || old.size !== x.size) d.clips[k] = { path: x.path, size: x.size, mtime: x.mtime, root: x.root, folder: path.relative(x.root, path.dirname(x.path)), ...(x.kind === 'image' ? { photo: true } : {}) };
    }
    this.save();
    return this.status();
  }

  status() {
    const all = Object.values(this.load().clips).filter(c => !c.missing);
    const todo = all.filter(c => !c.desc && !c.error);
    return {
      total: all.length, described: all.filter(c => c.desc).length, todo: todo.length, failed: all.filter(c => c.error).length,
      perRun: Math.min(PER_RUN, todo.length), requests: Math.ceil(Math.min(PER_RUN, todo.length) / BATCH), batch: BATCH
    };
  }

  async frames(c) {
    if (c.photo) {
      // a photo is its own single frame; as b-roll it can hold for up to 8 s
      const { out: buf } = await media.run(media.ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-i', c.path,
        '-frames:v', '1', '-vf', `scale=${FRAME_W}:-2`, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '5', '-'], { binary: true });
      if (!buf || !buf.length) throw new Error('could not read the photo');
      const info = await media.probe(c.path).catch(() => ({}));
      Object.assign(c, { duration: 8, width: info.width, height: info.height, created: c.created || new Date(c.mtime).toISOString() });
      fs.mkdirSync(this.thumbs, { recursive: true });
      c.thumb = path.join(this.thumbs, hash(keyOf(c.path)) + '.jpg');
      fs.writeFileSync(c.thumb, buf);
      return [buf];
    }
    const info = await media.probe(c.path);
    Object.assign(c, { duration: info.duration, width: info.width, height: info.height, created: info.created || new Date(c.mtime).toISOString() });
    const out = [];
    for (const f of FRAMES) {
      const t = Math.max(0, Math.min(info.duration - 0.1, info.duration * f));
      const { out: buf } = await media.run(media.ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', '-ss', t.toFixed(2), '-i', c.path,
        '-frames:v', '1', '-vf', `scale=${FRAME_W}:-2`, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '5', '-'], { binary: true });
      if (buf && buf.length) out.push(buf);
    }
    if (!out.length) throw new Error('could not read any frames');
    fs.mkdirSync(this.thumbs, { recursive: true });
    c.thumb = path.join(this.thumbs, hash(keyOf(c.path)) + '.jpg');
    fs.writeFileSync(c.thumb, out[Math.min(1, out.length - 1)]);
    return out;
  }

  // Describe clips that aren't described yet, newest footage first, up to `limit` per run.
  // Saves after every request, so it can be stopped and picked up later.
  async describe(settings, { model, onProgress = () => {}, isCancelled = () => false, limit = PER_RUN, batch = BATCH } = {}) {
    const d = this.load();
    const todo = Object.values(d.clips).filter(c => !c.missing && !c.desc && !c.error)
      .sort((a, b) => b.mtime - a.mtime).slice(0, limit);
    let done = 0, stopped = null;
    for (let i = 0; i < todo.length && !isCancelled() && !stopped; i += batch) {
      const group = todo.slice(i, i + batch);
      const content = [], ok = [];
      for (const c of group) {
        try {
          const frames = await this.frames(c);
          content.push({ type: 'text', text: c.photo ? `Clip ${ok.length + 1}: a photo, ${c.folder ? c.folder + path.sep : ''}${path.basename(c.path)}, dated ${String(c.created).slice(0, 10)}:`
            : `Clip ${ok.length + 1}: ${c.folder ? c.folder + path.sep : ''}${path.basename(c.path)}, ${c.duration.toFixed(1)} s, recorded ${String(c.created).slice(0, 10)}. ${frames.length} frames spread across it:` },
            ...frames.map(b => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.toString('base64') } })));
          ok.push(c);
        } catch (e) { c.error = String(e.message).slice(0, 200); done++; }
      }
      if (ok.length) {
        content.push({ type: 'text', text: `Describe each of the ${ok.length} clips above. Return one entry per clip, in order, with clip set to its number.` });
        try {
          const r = await claude.ask(settings, { model, system: DESCRIBE_SYSTEM, schema: DESCRIBE_SCHEMA, effort: 'low', withUsage: true, content });
          for (const [k, c] of ok.entries()) {
            const x = (r.data.clips || []).find(y => y.clip === k + 1) || (r.data.clips || [])[k];
            if (!x) { c.error = 'no description came back'; continue; }
            const { clip, ...rest } = x;
            Object.assign(c, rest, { indexedAt: new Date().toISOString(), indexedWith: r.model });
          }
        } catch (e) {
          // not signed in, usage limit, Claude Code missing, cancelled: stop the run, keep what's done
          if (/usage limit|signed in|not installed|Could not start|Cancelled|too long/i.test(e.message)) stopped = e;
          else for (const c of ok) c.error = String(e.message).slice(0, 200);
        }
        if (!stopped) done += ok.length;
      }
      this.save();
      onProgress({ stage: `Describing footage ${done}/${todo.length}: ${path.basename(group.at(-1).path)}`, pct: done / Math.max(1, todo.length) });
    }
    this.save();
    if (stopped && !/Cancelled/.test(stopped.message)) throw new Error(`${stopped.message} ${done} clips were described; press Describe again later to continue.`);
    if (isCancelled() || stopped) throw new Error('Cancelled');
    return { described: done, left: this.status().todo };
  }

  retryFailed() { for (const c of Object.values(this.load().clips)) delete c.error; this.save(); }

  // Compact catalog for matching: one line per described clip.
  catalog({ exclude = [] } = {}) {
    return Object.values(this.load().clips)
      .filter(c => c.desc && !c.missing && !exclude.some(x => keyOf(c.path).startsWith(keyOf(x))))
      .map(c => ({ id: hash(keyOf(c.path)).slice(0, 8), path: c.path, date: String(c.created || '').slice(0, 10), dur: +(c.duration || 0).toFixed(1),
        desc: c.desc, tags: c.tags, quality: c.quality, people: c.people, thumb: c.thumb, ...(c.photo ? { photo: true } : {}) }));
  }
  byId(id) { return this.catalog().find(c => c.id === id); }
}

const DESCRIBE_SYSTEM = `You catalog a creator's personal video archive so clips can be found later to use as b-roll in his videos. For each clip you see a few frames. Describe what is visibly in it, concretely and briefly: who or what, doing what, where, and any visible text, objects or events that someone might search for (e.g. "drone on a launch rail in a desert", "father and son at a dinner table in a cabin", "hospital hallway", "PC build, GPU close-up"). Do not guess names of people. If a clip's frames differ a lot, describe the sequence. Keep each clip separate. quality: usable, or the main problem (shaky, dark, blurry, mostly black, screen recording, accidental). people: how many people are visible at most.`;
const CLIP_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['clip', 'desc', 'tags', 'setting', 'people', 'quality', 'shot'],
  properties: {
    clip: { type: 'integer' }, desc: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, setting: { type: 'string' },
    people: { type: 'integer' }, quality: { type: 'string' }, shot: { type: 'string' }
  }
};
const DESCRIBE_SCHEMA = { type: 'object', additionalProperties: false, required: ['clips'], properties: { clips: { type: 'array', items: CLIP_SCHEMA } } };

module.exports = { Library, BATCH, PER_RUN };
