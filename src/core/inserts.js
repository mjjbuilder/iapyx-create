// Layer 3 inserts that Claude can build and fix from notes.
//
// 1. plan    Claude reads the open notes and the inserts, decides what each insert
//            should be (a slideshow or a card with words), what every picture in it must
//            show, its order, song, fades and text, and which notes that covers.
// 2. pick    For an insert that needs new pictures, Claude reads the footage library's
//            descriptions and lists likely candidates.
// 3. look    Claude looks at every candidate picture (in batches) next to the reference
//            picture: keep or drop, which way is up, roughly how old the main person is,
//            and how good it is.
// 4. order   Here: drop repeats (by a picture fingerprint, also against the b-roll),
//            order by age (or date), fit the count to the song, reference picture last.
const fs = require('fs');
const path = require('path');
const media = require('./media');
const claude = require('./claude');
let ask = (...a) => claude.ask(...a);
const { segLen, cuePlacements } = require('./edit');

const abs = (dir, f) => (path.isAbsolute(f) ? f : path.join(dir, f));
const itemsOf = ins => (ins.items || []).map(x => (typeof x === 'string' ? { path: x } : x)).filter(x => x && x.path);
const fmt = t => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };

// Small JPEG of a picture or of a clip's middle, for Claude to look at.
async function look(file, w = 384) {
  const kind = media.kindOf(file);
  let ss = [];
  if (kind === 'video') { const i = await media.probe(file).catch(() => ({})); ss = ['-ss', String(Math.max(0, (i.duration || 2) / 2).toFixed(2))]; }
  const { out } = await media.run(media.ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', ...ss, '-i', file, '-frames:v', '1',
    '-vf', `scale=${w}:${w}:force_original_aspect_ratio=decrease`, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '6', '-'], { binary: true });
  if (!out || !out.length) throw new Error('could not read ' + file);
  return out;
}
// 64-bit picture fingerprint (difference hash), to find the same picture twice
async function fingerprint(file) {
  const kind = media.kindOf(file);
  let ss = [];
  if (kind === 'video') { const i = await media.probe(file).catch(() => ({})); ss = ['-ss', String(Math.max(0, (i.duration || 2) / 2).toFixed(2))]; }
  const { out } = await media.run(media.ffmpegPath(), ['-hide_banner', '-nostdin', '-v', 'error', ...ss, '-i', file, '-frames:v', '1',
    '-vf', 'scale=9:8:flags=area,format=gray', '-f', 'rawvideo', '-'], { binary: true });
  if (!out || out.length < 72) return null;
  let bits = '';
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += out[y * 9 + x] > out[y * 9 + x + 1] ? '1' : '0';
  return bits;
}
const near = (a, b) => { if (!a || !b) return false; let d = 0; for (let i = 0; i < 64; i++) if (a[i] !== b[i]) d++; return d <= 6; };

// Where each insert sits after the talking (seconds), from the last preview, or estimated.
async function ranges(dir, p) {
  const T = p.segments.reduce((a, s) => a + segLen(s), 0);
  const lay = p.previewLayout && Math.abs(p.previewLayout.talk - T) < 0.05 ? p.previewLayout : null;
  const on = (p.inserts || []).filter(x => !x.off && itemsOf(x).length);
  if (lay) return on.map((ins, i) => ({ id: ins.id, ...(lay.extras[i] ? { at: lay.extras[i].at, len: lay.extras[i].len } : { at: T, len: 0 }) }));
  let at = T;
  const out = [];
  for (const ins of on) {
    let len = ins.kind === 'card' ? (+ins.hold || 7) : itemsOf(ins).length * (+ins.per || 3);
    if (ins.kind !== 'card' && ins.song && ins.fit !== false) {
      const sd = (await media.probe(abs(dir, ins.song)).catch(() => ({}))).duration || 0;
      if (sd > len) len = sd - (+ins.songIn || 0);
    }
    len += ins.gap == null ? 1 : +ins.gap;
    out.push({ id: ins.id, at, len });
    at += len;
  }
  return out;
}

// ---------- Claude ----------
const PLAN_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'inserts', 'notes'],
  properties: {
    summary: { type: 'string' },
    inserts: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['id', 'kind', 'name', 'pick', 'instruction', 'order', 'referenceLast', 'song', 'songFromTalk', 'gap', 'fadeIn', 'fadeOut', 'zoom', 'text', 'sub', 'hold', 'remove', 'drop'],
      properties: {
        id: { type: 'string' }, kind: { type: 'string', enum: ['slides', 'card'] }, name: { type: 'string' },
        pick: { type: 'boolean' }, instruction: { type: 'string' }, order: { type: 'string', enum: ['age', 'date', 'keep'] },
        referenceLast: { type: 'boolean' }, song: { type: 'integer' }, songFromTalk: { type: 'boolean' },
        gap: { type: 'number' }, fadeIn: { type: 'boolean' }, fadeOut: { type: 'boolean' }, zoom: { type: 'number' },
        text: { type: 'string' }, sub: { type: 'string' }, hold: { type: 'number' }, remove: { type: 'boolean' },
        drop: { type: 'array', items: { type: 'integer' } } } } },
    notes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'handled', 'reply'],
      properties: { id: { type: 'string' }, handled: { type: 'boolean' }, reply: { type: 'string' } } } } } };

const PLAN_SYSTEM = `You are the editor of the inserts in a talking-head video app. Inserts play after the creator finishes talking, full screen, in order: a "slides" insert is a run of photos/clips with a slow push-in over one of their songs; a "card" insert is one picture with words on it, faded in from and out to black. Every insert starts after a short black gap (seconds, "gap"), and the talking fades out into the first one.

You get the creator's open notes (with times in the preview, and which insert they fall in, if any) and the current inserts. Decide, for each insert to keep or create:
- kind, name (short, for the app).
- pick: true if its pictures should be chosen again from their footage library (e.g. the notes say pictures don't fit, are the wrong person, repeat, or should follow a rule). Then "instruction" says exactly what must be in every picture and what must not, in plain words someone can check by looking (e.g. "the person in the thumbnail must be clearly visible; no pictures without them; not the creator alone; not crowds"). For a card, instruction describes the one picture to find.
- order: "age" (by the main person's age, young to old), "date" (by file date), or "keep".
- referenceLast: true if the last picture should be the reference picture (the video's thumbnail) or the one matching it.
- song: number of the song (from the list) or -1 for none; songFromTalk: true if the song is already playing at the end of the talking and should carry on from there.
- gap (seconds of black before it, usually 1 to 2), fadeIn, fadeOut (to black), zoom (constant slow push-in amount over each picture, 0.03 to 0.08; 0.05 is gentle).
- text and sub: words on a card (e.g. "In loving memory of ...", and the dates under it); empty for slides.
- hold: seconds a card stays (6 to 9).
- remove: true to delete an existing insert. drop: positions (from 0) of current pictures to remove when pick is false.
Use the existing insert ids; use "new1", "new2" for new ones. Return them in the order they should play.
For each note: handled = true if it's about the inserts (the ending, slideshow, memorial, pictures after the talking) and your plan covers it; reply is one short sentence to the creator. Notes about the main video, angles, b-roll during the talking or music during the talking: handled = false, reply "".`;

async function plan(settings, p, notes, { T, rangesList, tracks, thumbnail }) {
  const prompt = `The talking ends at ${fmt(T)} (${T.toFixed(1)} s).
Reference picture (the video's thumbnail): ${thumbnail ? path.basename(thumbnail) : 'none'}.
Songs: ${tracks.map((t, i) => `${i}. ${t.name}`).join('; ') || 'none'}
Music playing at the end of the talking: ${JSON.stringify(cuePlacements(p, T).filter(c => c.end >= T - 2).map(c => ({ song: tracks.findIndex(t => t.src === c.track), name: path.basename(c.track) })))}

Current inserts (in order): ${JSON.stringify((p.inserts || []).map(x => ({ id: x.id, kind: x.kind || 'slides', name: x.name, off: !!x.off, pictures: itemsOf(x).length, song: tracks.findIndex(t => t.src === x.song), songFromTalk: !!x.songFromTalk, source: x.source, query: x.query, text: x.text || '', sub: x.sub || '',
    range: (() => { const r = rangesList.find(r => r.id === x.id); return r ? `${fmt(r.at)}-${fmt(r.at + r.len)}` : null; })() })), null, 1)}

Open notes:
${JSON.stringify(notes.map(n => { const r = rangesList.find(r => n.t >= r.at && n.t < r.at + r.len); return { id: n.id, at: fmt(n.t), layer: n.layer || 'any', insert: r ? r.id : (n.t >= T ? 'after the talking' : null), note: n.text }; }), null, 1)}`;
  return ask(settings, { system: PLAN_SYSTEM, prompt, schema: PLAN_SCHEMA, effort: 'high' });
}

const PICK_SCHEMA = { type: 'object', additionalProperties: false, required: ['ids'], properties: { ids: { type: 'array', items: { type: 'string' } } } };
async function pick(settings, catalog, instruction, max) {
  const lines = catalog.map(c => `${c.id} | ${c.date} | ${c.photo ? 'photo' : 'video ' + c.dur + 's'} | ${String(c.desc).replace(/\s+/g, ' ')} | ${(c.tags || []).join(', ')}`).join('\n');
  const r = await ask(settings, {
    system: `You search a creator's personal footage library by its written descriptions. List the ids of every item that could match the request, most likely first, up to ${max}. Descriptions never name people, so match on what's visible (e.g. a parent: an older adult, an adult with the creator as a child, a couple of parents). Include anything plausible: someone will look at each picture afterwards to check.`,
    prompt: `Request: ${instruction}\n\nLibrary (id | date | kind | description | tags):\n${lines}`, schema: PICK_SCHEMA, effort: 'medium' });
  const ids = new Set(catalog.map(c => c.id));
  return [...new Set(r.ids || [])].filter(id => ids.has(id)).slice(0, max);
}

const LOOK_SCHEMA = { type: 'object', additionalProperties: false, required: ['items'],
  properties: { items: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['n', 'keep', 'rot', 'age', 'score', 'matchesReference', 'why'],
    properties: { n: { type: 'integer' }, keep: { type: 'boolean' }, rot: { type: 'integer', enum: [0, 90, 180, 270] }, age: { type: 'number' }, score: { type: 'integer' }, matchesReference: { type: 'boolean' }, why: { type: 'string' } } } } } };
async function lookAt(settings, batch, instruction, refs) {
  const content = [{ type: 'text', text: `Rule for every picture: ${instruction}\n${refs.length ? 'First, the reference picture(s): use them to recognise the people the rule is about.' : ''}` }];
  for (const r of refs) content.push({ type: 'text', text: `Reference: ${r.label}` }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: r.buf.toString('base64') } });
  content.push({ type: 'text', text: `Now the ${batch.length} candidates, numbered.` });
  batch.forEach((c, i) => content.push({ type: 'text', text: `#${i}` }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: c.buf.toString('base64') } }));
  content.push({ type: 'text', text: 'For each candidate (n = its number): keep only if it clearly follows the rule; rot = degrees to turn it clockwise so it is upright (0 if fine); age = your rough guess of the main person\'s age in years in that picture (0 for a baby; -1 if not applicable); score 1-5 for how good it is (sharp, well lit, meaningful, faces visible); matchesReference = true if it is the same photo as the reference (or nearly); why = a few words.' });
  return ask(settings, { system: 'You look at pictures from a family archive and check each one against a rule. Be strict: when the rule says a person must be in it, drop pictures where you cannot see them.', content, schema: LOOK_SCHEMA, effort: 'medium' });
}

// ---------- the whole thing ----------
// Applies the plan to p (mutates). opts: { settings, lib, tracks, dir, onProgress, isCancelled }
async function revise(dir, p, notes, { settings, lib, tracks, onProgress = () => {}, isCancelled = () => false }) {
  const T = p.segments.reduce((a, s) => a + segLen(s), 0);
  const rangesList = await ranges(dir, p);
  const thumbnail = p.thumbnail && fs.existsSync(abs(dir, p.thumbnail)) ? abs(dir, p.thumbnail) : null;
  onProgress({ stage: 'Claude is planning the ending from your notes…', pct: 0.05 });
  const pl = await plan(settings, p, notes, { T, rangesList, tracks, thumbnail });
  const handled = (pl.notes || []).filter(n => n.handled);
  if (!(pl.inserts || []).length && !handled.length) return { summary: '', handled: [] };

  const brollPaths = new Set((p.broll || []).map(b => b.src));
  const brollPrints = [];
  const refs = thumbnail ? [{ label: 'the video thumbnail (shows who the video is about)', buf: await look(thumbnail, 512) }] : [];
  const out = [];
  for (const [k, pi] of (pl.inserts || []).entries()) {
    if (isCancelled()) throw new Error('Cancelled');
    const old = (p.inserts || []).find(x => x.id === pi.id);
    if (pi.remove) continue;
    const ins = { ...(old || {}), id: old ? old.id : Math.random().toString(36).slice(2, 10), kind: pi.kind, name: pi.name || (old && old.name) || 'Insert',
      song: pi.song >= 0 && tracks[pi.song] ? tracks[pi.song].src : '', songFromTalk: !!pi.songFromTalk && pi.song >= 0, gap: Math.max(0, Math.min(4, +pi.gap || 0)),
      fadeIn: pi.fadeIn, fadeOut: pi.fadeOut, zoom: Math.max(0, Math.min(0.15, +pi.zoom || 0.05)), text: pi.text || '', sub: pi.sub || '', hold: Math.max(3, Math.min(15, +pi.hold || 7)),
      instruction: pi.instruction || (old && old.instruction) || '', fit: pi.kind === 'card' ? (old && old.fit) || 'whole' : true, off: false };
    delete ins.songIn;
    let items = itemsOf(old || {});
    if (!pi.pick && (pi.drop || []).length) items = items.filter((_, i) => !pi.drop.includes(i));
    if (pi.pick && pi.instruction) {
      const card = pi.kind === 'card';
      onProgress({ stage: `${ins.name}: Claude is searching your footage library…`, pct: 0.1 + k * 0.4 });
      const catalog = lib.catalog({ exclude: [p.footageFolder].filter(Boolean) }).filter(c => !brollPaths.has(c.path) && (c.people == null || c.people > 0));
      const ids = await pick(settings, catalog, pi.instruction, card ? 40 : 160);
      const cands = ids.map(id => catalog.find(c => c.id === id)).filter(Boolean).filter(c => fs.existsSync(c.path));
      for (const it of items) if (!cands.some(c => c.path === it.path) && fs.existsSync(it.path)) cands.push({ id: 'cur', path: it.path, date: '' });
      // look at each one
      const seen = [];
      for (const c of cands) { try { c.buf = c.thumb && fs.existsSync(c.thumb) ? fs.readFileSync(c.thumb) : await look(c.path); seen.push(c); } catch { /* unreadable */ } }
      const B = 40;
      const kept = [];
      for (let i = 0; i < seen.length; i += B) {
        if (isCancelled()) throw new Error('Cancelled');
        onProgress({ stage: `${ins.name}: Claude is looking at pictures ${i + 1}-${Math.min(seen.length, i + B)} of ${seen.length}…`, pct: 0.15 + k * 0.4 + 0.3 * i / seen.length });
        const batch = seen.slice(i, i + B);
        const r = await lookAt(settings, batch, pi.instruction, refs);
        for (const x of r.items || []) { const c = batch[x.n]; if (c && x.keep) kept.push({ ...c, rot: x.rot || 0, age: x.age, score: x.score || 3, ref: !!x.matchesReference }); }
      }
      // repeats: the same picture twice, or one already shown as b-roll
      if (!brollPrints.length) for (const b of brollPaths) brollPrints.push(await fingerprint(b).catch(() => null));
      const uniq = [];
      for (const c of kept) {
        c.fp = await fingerprint(c.path).catch(() => null);
        if (brollPrints.some(f => near(f, c.fp))) continue;
        const twin = uniq.find(u => near(u.fp, c.fp));
        if (twin) { if (c.score > twin.score) Object.assign(twin, c); continue; }
        uniq.push(c);
      }
      if (card) {
        uniq.sort((a, b) => b.score - a.score);
        items = uniq.slice(0, 1).map(c => ({ path: c.path, ...(c.rot ? { rot: c.rot } : {}) }));
      } else {
        let list = uniq;
        let ref = pi.referenceLast ? list.find(c => c.ref) : null;
        list = list.filter(c => c !== ref);
        if (pi.order === 'age') list.sort((a, b) => (a.age < 0 ? 999 : a.age) - (b.age < 0 ? 999 : b.age) || String(a.date).localeCompare(String(b.date)));
        else if (pi.order === 'date') list.sort((a, b) => String(a.date).localeCompare(String(b.date)));
        // fit the count to the song: about 4 s a picture
        let room = 0;
        if (ins.song) {
          const sd = (await media.probe(abs(dir, ins.song)).catch(() => ({}))).duration || 0;
          let pos = 0;
          if (ins.songFromTalk) { const c = cuePlacements(p, T).filter(c => c.track === ins.song && c.end >= T - 1.5).pop(); pos = c ? c.trackIn + (T - c.at) : 0; }
          room = sd - pos - ins.gap;
        }
        const max = room > 0 ? Math.max(5, Math.floor(room / 4)) : 40;
        while (list.length + (pi.referenceLast ? 1 : 0) > max) {
          // drop the weakest picture, but never thin out one stretch of life too much
          let wi = 0;
          list.forEach((c, i) => { if (c.score < list[wi].score) wi = i; });
          list.splice(wi, 1);
        }
        items = list.map(c => ({ path: c.path, ...(c.rot ? { rot: c.rot } : {}) }));
        if (pi.referenceLast) items.push(ref ? { path: ref.path, ...(ref.rot ? { rot: ref.rot } : {}) } : thumbnail ? { path: thumbnail } : null);
        items = items.filter(Boolean);
      }
      ins.source = 'claude';
    }
    ins.items = items;
    out.push(ins);
  }
  p.inserts = out;
  return { summary: pl.summary, handled };
}

module.exports = { _setAsk: fn => { ask = fn; }, revise, ranges, fingerprint, near, look, itemsOf };
