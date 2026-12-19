// Footage index: every video in your footage folders, described by Claude from a few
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

// $ per million tokens (input, output), Claude API list prices, Dec 2026
const PRICES = { 'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5], 'claude-fable-5-2': [8, 40] };
const FRAMES = [0.12, 0.38, 0.62, 0.88];
const FRAME_W = 512;
// measured per clip: 4 frames at 512 px wide (~200 tokens each) + instructions, and a short answer
const TOKENS_IN = 1250, TOKENS_OUT = 220;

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
        if (media.kindOf(f) !== 'video') continue;
        if (exclude.some(x => keyOf(f).startsWith(keyOf(x) + path.sep) || keyOf(f) === keyOf(x))) continue;
        let st; try { st = fs.statSync(f); } catch { continue; }
        if (st.size < minSize) continue; // skip tiny accidental clips
        const dup = path.basename(f).toLowerCase() + ':' + st.size;
        if (seen.has(dup)) continue;
        seen.set(dup, f);
        found.push({ path: f, size: st.size, mtime: st.mtimeMs, root: r });
      }
    }
    const keys = new Set(found.map(x => keyOf(x.path)));
    for (const k of Object.keys(d.clips)) if (!keys.has(k)) d.clips[k].missing = true; else delete d.clips[k].missing;
    for (const x of found) {
      const k = keyOf(x.path), old = d.clips[k];
      if (!old || old.size !== x.size) d.clips[k] = { path: x.path, size: x.size, mtime: x.mtime, root: x.root, folder: path.relative(x.root, path.dirname(x.path)) };
    }
    this.save();
    return this.status();
  }

  status(model) {
    const all = Object.values(this.load().clips).filter(c => !c.missing);
    const todo = all.filter(c => !c.desc && !c.error);
    const [pi, po] = PRICES[model] || PRICES['claude-opus-5-5'];
    return {
      total: all.length, described: all.filter(c => c.desc).length, todo: todo.length, failed: all.filter(c => c.error).length,
      estimate: +(todo.length * (TOKENS_IN * pi + TOKENS_OUT * po) / 1e6).toFixed(2),
      perClip: +((TOKENS_IN * pi + TOKENS_OUT * po) / 1e6).toFixed(4)
    };
  }

  async frames(c) {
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

  // Describe every clip that isn't described yet. Saves as it goes, so it can be
  // stopped and picked up later.
  async describe(settings, { model, onProgress = () => {}, isCancelled = () => false, concurrency = 4 } = {}) {
    const d = this.load();
    const todo = Object.values(d.clips).filter(c => !c.missing && !c.desc && !c.error)
      .sort((a, b) => b.mtime - a.mtime); // newest footage first
    let done = 0, spent = 0, sinceSave = 0;
    const [pi, po] = PRICES[model] || PRICES['claude-opus-5-5'];
    const one = async c => {
      try {
        const frames = await this.frames(c);
        const r = await claude.ask(settings, {
          model, system: DESCRIBE_SYSTEM, schema: DESCRIBE_SCHEMA, maxTokens: 4000, effort: 'low', withUsage: true,
          content: [
            ...frames.map(b => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b.toString('base64') } })),
            { type: 'text', text: `Clip: ${c.folder ? c.folder + path.sep : ''}${path.basename(c.path)}, ${c.duration.toFixed(1)} s, recorded ${String(c.created).slice(0, 10)}. These are ${frames.length} frames spread across it.` }
          ]
        });
        Object.assign(c, r.data, { indexedAt: new Date().toISOString(), indexedWith: r.model });
        spent += (r.usage.input_tokens * pi + r.usage.output_tokens * po + (r.usage.cache_read_input_tokens || 0) * pi * 0.1) / 1e6;
      } catch (e) {
        if (/API key|rate limited|reach Claude|cannot use that model/.test(e.message)) throw e; // stop the run
        c.error = String(e.message).slice(0, 200);
      }
      done++; sinceSave++;
      if (sinceSave >= 10) { this.save(); sinceSave = 0; }
      onProgress({ stage: `Describing footage ${done}/${todo.length}: ${path.basename(c.path)}`, pct: done / todo.length, spent });
    };
    const queue = [...todo];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length && !isCancelled()) await one(queue.shift());
    });
    try { await Promise.all(workers); } finally { this.save(); }
    if (isCancelled()) throw new Error('Cancelled');
    return { described: done, spent: +spent.toFixed(2) };
  }

  retryFailed() { for (const c of Object.values(this.load().clips)) delete c.error; this.save(); }

  // Compact catalog for matching: one line per described clip.
  catalog({ exclude = [] } = {}) {
    return Object.values(this.load().clips)
      .filter(c => c.desc && !c.missing && !exclude.some(x => keyOf(c.path).startsWith(keyOf(x))))
      .map(c => ({ id: hash(keyOf(c.path)).slice(0, 8), path: c.path, date: String(c.created || '').slice(0, 10), dur: +(c.duration || 0).toFixed(1),
        desc: c.desc, tags: c.tags, quality: c.quality, people: c.people, thumb: c.thumb }));
  }
  byId(id) { return this.catalog().find(c => c.id === id); }
}

const DESCRIBE_SYSTEM = `You catalog a creator's personal video archive so clips can be found later to use as b-roll in his videos. You see a few frames from one clip. Describe what is visibly in it, concretely and briefly: who or what, doing what, where, and any visible text, objects or events that someone might search for (e.g. "drone on a launch rail in a desert", "father and son at a dinner table in a cabin", "hospital hallway", "PC build, GPU close-up"). Do not guess names of people. If the frames differ a lot, describe the sequence. quality: usable, or the main problem (shaky, dark, blurry, mostly black, screen recording, accidental). people: how many people are visible at most.`;
const DESCRIBE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['desc', 'tags', 'setting', 'people', 'quality', 'shot'],
  properties: {
    desc: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, setting: { type: 'string' },
    people: { type: 'integer' }, quality: { type: 'string' }, shot: { type: 'string' }
  }
};

module.exports = { Library, PRICES };
