// The edit: footage folder -> clips -> segments, and every change made to it.
//
//   clips     videos found in the footage folder, in filename order (cameras name
//             files in shooting order). Paths only; footage is never touched.
//   segments  [{clip, in, out}] played in order. Built automatically ("put it together")
//             with long pauses cut out, then changed by review notes.
//   history   a snapshot before every change, so any revision can be undone.
const fs = require('fs');
const path = require('path');
const media = require('./media');
const grade = require('./grade');
const multicam = require('./multicam');

const round = v => Math.round(v * 1000) / 1000;
const segLen = s => Math.max(0, s.out - s.in);
const totalLength = p => (p.segments || []).reduce((a, s) => a + segLen(s), 0);
const newId = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// Output frame rate from the first clip (keeps 23.976 / 29.97 exact).
function fpsOf(clips) {
  const f = ((clips || []).find(c => c.fps) || {}).fps || 30;
  const known = [[23.976, '24000/1001'], [24, '24'], [25, '25'], [29.97, '30000/1001'], [30, '30'], [50, '50'], [59.94, '60000/1001'], [60, '60']];
  let best = known[4];
  for (const k of known) if (Math.abs(k[0] - f) < Math.abs(best[0] - f)) best = k;
  return best[1];
}

// Find the videos in the footage folder. Clips already known keep their id (notes and
// segments point at it); clips whose file is gone are dropped.
async function scanFootage(p, onProgress = () => {}) {
  if (!p.footageFolder || !fs.existsSync(p.footageFolder)) throw new Error('Pick the folder with your footage first.');
  const files = media.walk(p.footageFolder).filter(f => media.kindOf(f) === 'video')
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const old = new Map((p.clips || []).map(c => [c.src.toLowerCase(), c]));
  const clips = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const size = fs.statSync(f).size;
    const known = old.get(f.toLowerCase());
    if (known && known.size === size) { clips.push(known); continue; }
    onProgress({ stage: `Reading ${path.basename(f)}`, pct: i / files.length });
    const info = await media.probe(f);
    if (!info.width) continue;
    clips.push({ id: known ? known.id : newId(), src: f, name: path.relative(p.footageFolder, f), size,
      duration: info.duration, width: info.width, height: info.height, fps: info.fps, hasAudio: info.hasAudio, created: info.created });
  }
  p.clips = clips;
  return p;
}

// Copy music into <project>/assets/music so the project carries its own songs.
async function addMusic(dir, p, files) {
  const mdir = path.join(dir, 'assets', 'music');
  fs.mkdirSync(mdir, { recursive: true });
  for (const f of files) {
    let dest = path.join(mdir, path.basename(f));
    if (path.resolve(f).toLowerCase() !== path.resolve(dest).toLowerCase()) {
      if (fs.existsSync(dest) && fs.statSync(dest).size !== fs.statSync(f).size) {
        const { name, ext } = path.parse(dest);
        for (let i = 2; fs.existsSync(dest); i++) dest = path.join(mdir, `${name} (${i})${ext}`);
      }
      if (!fs.existsSync(dest)) fs.copyFileSync(f, dest);
    }
    const rel = path.relative(dir, dest);
    if ((p.music || []).some(m => m.src === rel)) continue;
    const info = await media.probe(dest);
    p.music.push({ src: rel, name: path.basename(dest), duration: info.duration });
  }
  return p;
}

// Music from a folder: every audio file in it (and its subfolders), used where it is
// (not copied). Songs keep their order if they were there before; new ones go last.
async function scanMusic(p, folder) {
  if (!folder || !fs.existsSync(folder)) throw new Error('That music folder was not found. Is the drive plugged in?');
  const files = media.walk(folder).filter(f => media.kindOf(f) === 'audio')
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const old = new Map((p.music || []).map(m => [String(m.src).toLowerCase(), m]));
  const keep = [], added = [];
  for (const f of files) {
    const known = old.get(f.toLowerCase());
    if (known) { keep.push(known); continue; }
    const info = await media.probe(f).catch(() => null);
    if (!info || !info.duration) continue;
    added.push({ src: f, name: path.relative(folder, f), duration: info.duration, skip: true });  // you tick the ones to use
  }
  keep.sort((a, b) => (p.music || []).indexOf(a) - (p.music || []).indexOf(b));
  p.musicFolder = folder;
  p.music = [...keep.filter(m => !m.skip), ...keep.filter(m => m.skip), ...added];
  p.musicPlan = (p.musicPlan || []).filter(c => p.music.some(m => m.src === c.track));
  return p;
}

// Clips -> segments. With removePauses each clip is split into its speaking parts:
// silences longer than minPause are cut, keeping `pad` seconds around speech.
async function assemble(p, onProgress = () => {}) {
  const segs = [];
  const c = p.cut;
  const clips = multicam.mainClips(p);  // the side camera only supplies picture
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    onProgress({ stage: `Finding pauses in ${path.basename(clip.src)}`, pct: i / clips.length });
    let ranges = [{ start: 0, end: clip.duration }];
    if (c.removePauses && clip.hasAudio) {
      const speech = await media.speechRanges(clip.src, clip.duration, { noiseDb: c.noiseDb, minSilence: c.minPause });
      ranges = [];
      for (const r of speech) {
        const s = Math.max(0, r.start - c.pad), e = Math.min(clip.duration, r.end + c.pad);
        const last = ranges[ranges.length - 1];
        if (last && s - last.end < 0.25) last.end = e; else ranges.push({ start: s, end: e });
      }
      ranges = ranges.filter(r => r.end - r.start >= 0.4);
      if (!ranges.length) ranges = [{ start: 0, end: clip.duration }];
    }
    for (const r of ranges) segs.push({ clip: clip.id, in: round(r.start), out: round(r.end) });
  }
  p.segments = segs;
  return p;
}

// Preview time -> where it is in the edit and in the source clip.
function locate(p, t) {
  let acc = 0;
  for (let i = 0; i < p.segments.length; i++) {
    const s = p.segments[i], L = segLen(s);
    if (t < acc + L || i === p.segments.length - 1) {
      const clip = p.clips.find(c => c.id === s.clip);
      return { index: i, segment: s, clip, start: acc, sourceTime: round(s.in + Math.min(L, Math.max(0, t - acc))) };
    }
    acc += L;
  }
  return null;
}

// Remove the preview range [t0, t1] from the edit, splitting segments as needed.
function cutRange(p, t0, t1) {
  if (t1 < t0) [t0, t1] = [t1, t0];
  const out = [];
  let acc = 0;
  for (const s of p.segments) {
    const L = segLen(s), a = acc, b = acc + L;
    acc = b;
    if (t1 <= a || t0 >= b) { out.push(s); continue; }
    if (t0 > a) out.push({ ...s, out: round(s.in + (t0 - a)) });
    if (t1 < b) out.push({ ...s, in: round(s.in + (t1 - a)) });
  }
  p.segments = out.filter(s => segLen(s) >= 0.05);
  return p;
}

function snapshot(p, label) {
  p.history = p.history || [];
  p.history.push({ revision: p.revision, at: new Date().toISOString(), label,
    segments: p.segments, grade: p.grade, musicMix: p.musicMix, broll: p.broll || [], musicPlan: p.musicPlan || [], notes: p.notes.map(n => ({ id: n.id, resolvedIn: n.resolvedIn, reply: n.reply })) });
  if (p.history.length > 50) p.history.shift();
}

function undo(p) {
  const h = (p.history || []).pop();
  if (!h) return p;
  Object.assign(p, { segments: h.segments, grade: h.grade, musicMix: h.musicMix, broll: h.broll || p.broll || [], musicPlan: h.musicPlan || p.musicPlan || [], revision: h.revision });
  for (const n of p.notes) {
    const was = (h.notes || []).find(x => x.id === n.id);
    if (was) { n.resolvedIn = was.resolvedIn; n.reply = was.reply; } else if (n.resolvedIn > p.revision) { delete n.resolvedIn; delete n.reply; }
  }
  return p;
}

// Check an edit that came back from Claude before accepting it.
// Layer 4 touches on one part: how it comes in, and a punch-in zoom.
const TRANSITIONS = ['cut', 'fade', 'dip', 'flash'];
function normFx(fx) {
  if (!fx) return null;
  const o = {};
  if (TRANSITIONS.includes(fx.tin) && fx.tin !== 'cut') o.tin = fx.tin;
  const z = Math.round(+fx.zoom || 0);
  if (z > 0) o.zoom = Math.min(40, z);
  if (fx.why) o.why = String(fx.why).slice(0, 200);
  return o.tin || o.zoom ? o : null;
}

// Ums and uhs: cut each filler word out of the parts it falls in, using the
// word timings from the transcript. Returns how many were cut.
const FILLERS = new Set(['um', 'umm', 'ummm', 'uh', 'uhh', 'uhm', 'uhhm', 'er', 'erm', 'ehm', 'ah', 'ahh', 'hmm', 'hm', 'mm', 'mmm']);
const isFiller = w => FILLERS.has(String(w).toLowerCase().replace(/[^a-z]/g, ''));
// Every filler inside the edit, in order, with its preview time and the words around
// it, so the creator can listen and choose. key = clip + source time.
const fillerKey = (clip, w) => `${clip}@${w.start.toFixed(2)}`;
function findFillers(p, transcripts) {
  const out = [];
  let acc = 0;
  for (const s of p.segments) {
    const ws = (transcripts[s.clip] || {}).words || [];
    ws.forEach((w, i) => {
      if (!isFiller(w.w) || w.start < s.in - 0.05 || w.end > s.out + 0.05) return;
      const before = ws.slice(Math.max(0, i - 6), i).map(x => x.w).join(' ');
      const after = ws.slice(i + 1, i + 7).map(x => x.w).join(' ');
      out.push({ key: fillerKey(s.clip, w), word: w.w, at: +(acc + Math.max(0, w.start - s.in)).toFixed(2), dur: +(w.end - w.start).toFixed(2), before, after });
    });
    acc += segLen(s);
  }
  return out;
}

function removeFillers(p, transcripts, { pad = 0.02, only = null } = {}) {
  let n = 0;
  const out = [];
  for (const s of p.segments) {
    const t = transcripts[s.clip];
    const cuts = (t ? t.words : []).filter(w => isFiller(w.w) && w.start >= s.in - 0.05 && w.end <= s.out + 0.05 && (!only || only.has(fillerKey(s.clip, w))))
      .map(w => [Math.max(s.in, w.start - pad), Math.min(s.out, w.end + pad)]).sort((a, b) => a[0] - b[0]);
    if (!cuts.length) { out.push(s); continue; }
    let t0 = s.in, first = true;
    const keep = [];
    for (const [a, b] of cuts) {
      if (a > t0) keep.push([t0, a]);
      t0 = Math.max(t0, b); n++;
    }
    if (s.out > t0) keep.push([t0, s.out]);
    for (const [a, b] of keep) {
      if (b - a < 0.15) continue;
      const seg = { ...s, in: round(a), out: round(b) };
      if (!first) delete seg.fx;
      first = false;
      out.push(seg);
    }
  }
  if (!out.length) throw new Error('That would leave the video empty.');
  p.segments = out;
  return n;
}

// Put a stretch of a clip back into the edit where it belongs (next to the parts of the
// same clip around it), joining it to a neighbour that it touches.
function restoreRange(p, clip, a, b) {
  a = round(a); b = round(b);
  if (!(b > a)) throw new Error('Nothing to put back.');
  const segs = p.segments;
  let i = -1;
  segs.forEach((s, k) => { if (s.clip === clip && s.out <= a + 0.05) i = k; });
  const prev = segs[i], next = segs[i + 1];
  if (prev && Math.abs(prev.out - a) <= 0.15) { prev.out = b; if (next && next.clip === clip && Math.abs(next.in - b) <= 0.15 && next.angle === prev.angle) { prev.out = next.out; segs.splice(i + 1, 1); } return; }
  if (next && next.clip === clip && Math.abs(next.in - b) <= 0.15) { next.in = a; return; }
  segs.splice(i + 1, 0, { clip, in: a, out: b, ...(prev && prev.angle ? { angle: prev.angle } : {}) });
}

function validateEdit(p, e) {
  if (!e || !Array.isArray(e.segments)) throw new Error('The revision has no segments.');
  const segs = e.segments.map((s, i) => {
    const clip = p.clips.find(c => c.id === s.clip);
    if (!clip) throw new Error(`Part ${i + 1} of the revision uses a clip that doesn't exist.`);
    const a = Math.max(0, +s.in), b = Math.min(clip.duration, +s.out);
    if (!(b > a)) throw new Error(`Part ${i + 1} of the revision ends before it starts.`);
    const seg = { clip: s.clip, in: round(a), out: round(b) };
    if (s.angle === 'side' && multicam.sideFor(p, s.clip, seg.in, seg.out)) seg.angle = 'side';
    // touches (layer 4) and take labels stay with the part they were on
    let best = null, ov = 0;
    for (const o of p.segments || []) {
      if (o.clip !== seg.clip) continue;
      const x = Math.min(o.out, seg.out) - Math.max(o.in, seg.in);
      if (x > ov) { ov = x; best = o; }
    }
    if (best && best.take != null) seg.take = best.take;
    const fx = normFx(s.fx || (best && best.fx));
    if (fx) seg.fx = fx;
    return seg;
  });
  if (!segs.length) throw new Error('The revision would leave the video empty.');
  const mm = { ...p.musicMix, ...(e.musicMix || {}) };
  mm.volume = Math.max(0, Math.min(100, +mm.volume || 0));
  mm.fadeIn = Math.max(0, Math.min(30, +mm.fadeIn || 0));
  mm.fadeOut = Math.max(0, Math.min(30, +mm.fadeOut || 0));
  mm.duck = !!mm.duck;
  mm.mute = (Array.isArray(mm.mute) ? mm.mute : []).map(r => ({ start: +r.start || 0, end: +r.end || 0 })).filter(r => r.end > r.start);
  return { segments: segs, grade: grade.normalize({ ...e.grade, lut: p.grade && p.grade.lut }), musicMix: mm };
}

// B-roll is anchored to the talking head's own time (clip + second), so it stays with
// its sentence when the edit around it changes. Returns where each one lands in the
// edit now; b-roll whose sentence was cut out is left out.
function brollPlacements(p) {
  const out = [];
  for (const b of p.broll || []) {
    let acc = 0;
    for (const s of p.segments) {
      if (s.clip === b.clip && b.t + b.dur > s.in && b.t < s.out) {
        const a = Math.max(b.t, s.in);
        out.push({ ...b, at: round(acc + a - s.in) });
        break;
      }
      acc += segLen(s);
    }
  }
  return out.sort((x, y) => x.at - y.at);
}

// Preview time -> anchor (clip + source second)
function anchorAt(p, t) { const l = locate(p, t); return l ? { clip: l.segment.clip, t: l.sourceTime } : null; }

// B-roll from Claude: [{at (preview s), dur, id (catalog id), srcIn, why}] -> anchored entries.
function anchorBroll(p, items, catalog) {
  const out = (p.broll || []).filter(b => b.custom);  // the creator's own clips stay
  for (const it of items || []) {
    const c = catalog.find(x => x.id === it.id);
    if (!c) continue;
    const a = anchorAt(p, Math.max(0, +it.at || 0));
    if (!a) continue;
    const dur = Math.max(1, Math.min(+it.dur || 3, 12, c.dur || 12));
    const srcIn = Math.max(0, Math.min(+it.srcIn || 0, Math.max(0, (c.dur || dur) - dur)));
    out.push({ id: 'b' + Math.random().toString(36).slice(2, 8), clip: a.clip, t: a.t, dur: round(dur), src: c.path, srcIn: c.photo ? 0 : round(srcIn), lib: c.id, why: String(it.why || '').slice(0, 200), desc: c.desc, ...(c.photo ? { photo: true } : {}), ...(it.fit === 'whole' ? { fit: 'whole' } : {}) });
  }
  return out;
}

// ---- music score: which song plays where ----
// A cue is anchored to the talking head's words at its start and end (clip + second),
// like b-roll, so it stays with the moment it was scored for when the edit changes.
function posOf(p, a, { after = true } = {}) {
  if (!a) return null;
  let acc = 0;
  for (const s of p.segments) {
    if (s.clip === a.clip && a.t >= s.in && a.t <= s.out) return acc + a.t - s.in;
    acc += segLen(s);
  }
  // the exact word was cut: use the next part of the same clip that's still in
  acc = 0;
  for (const s of p.segments) {
    if (after && s.clip === a.clip && s.in >= a.t) return acc;
    acc += segLen(s);
  }
  return null;
}

function cuePlacements(p, total) {
  const T = total != null ? total : totalLength(p);
  const out = [];
  for (const c of p.musicPlan || []) {
    const at = c.startAnchor === 'start' ? 0 : posOf(p, c.startAnchor);
    let end = c.endAnchor === 'end' ? T : posOf(p, c.endAnchor);
    if (at == null) continue;
    if (end == null || end > T) end = T;
    if (end - at < 1) continue;
    out.push({ ...c, at: round(at), end: round(end) });
  }
  return out.sort((x, y) => x.at - y.at);
}

// Claude's cues [{track (index), at, end, trackIn, level, fadeIn, fadeOut, why}] -> anchored.
function anchorCues(p, cues, tracks, total) {
  const T = total != null ? total : totalLength(p);
  const out = [];
  for (const c of cues || []) {
    const tr = tracks[c.track];
    if (!tr) continue;
    const at = Math.max(0, +c.at || 0), end = Math.min(T, Math.max(at + 1, +c.end || T));
    const dur = end - at;
    const trackIn = Math.max(0, Math.min(+c.trackIn || 0, Math.max(0, (tr.duration || dur) - 1)));
    out.push({
      id: 'm' + Math.random().toString(36).slice(2, 8), track: tr.src, name: tr.name,
      startAnchor: at < 0.05 ? 'start' : anchorAt(p, at), endAnchor: end > T - 0.3 ? 'end' : anchorAt(p, end),
      trackIn: round(trackIn), level: Math.max(0, Math.min(150, +c.level || 100)),
      fadeIn: Math.max(0, Math.min(10, +c.fadeIn || 0)), fadeOut: Math.max(0, Math.min(10, +c.fadeOut || 0)), why: String(c.why || '').slice(0, 200)
    });
  }
  return out;
}

// Claude's picked takes [{clip, in, out}] -> segments. Inside each take, pauses
// longer than cut.minPause (from the word timings) are cut too, keeping cut.pad
// around the words. Every piece remembers which take it came from (for angles).
function takesToSegments(p, picks, transcripts) {
  const c = p.cut || {};
  const minPause = c.minPause || 0.6, pad = c.pad != null ? c.pad : 0.15;
  const segs = [];
  picks.forEach((k, take) => {
    const clip = p.clips.find(x => x.id === k.clip);
    if (!clip || clip.camera === 'side') return;
    const a = Math.max(0, +k.in), b = Math.min(clip.duration, +k.out);
    if (!(b - a >= 0.3)) return;
    const words = ((transcripts[clip.id] || {}).words || []).filter(w => w.end > a && w.start < b);
    let ranges = [{ start: a, end: b }];
    if (c.removePauses !== false && words.length) {
      ranges = [];
      let cur = { start: Math.max(a, words[0].start - pad), end: Math.min(b, words[0].end + pad) };
      for (const w of words.slice(1)) {
        if (w.start - cur.end > minPause - pad) { ranges.push(cur); cur = { start: Math.max(a, w.start - pad), end: Math.min(b, w.end + pad) }; }
        else cur.end = Math.min(b, w.end + pad);
      }
      ranges.push(cur);
      // the first and last words keep the take's own edges if Claude left room
      ranges[0].start = Math.max(a, Math.min(ranges[0].start, words[0].start - pad));
    }
    for (const r of ranges) if (r.end - r.start >= 0.25) segs.push({ clip: clip.id, in: round(r.start), out: round(r.end), take });
  });
  if (!segs.length) throw new Error('Claude picked no usable takes.');
  return segs;
}

module.exports = { restoreRange, normFx, TRANSITIONS, removeFillers, findFillers, isFiller, scanMusic, takesToSegments, posOf, cuePlacements, anchorCues, brollPlacements, anchorAt, anchorBroll, scanFootage, addMusic, assemble, locate, cutRange, snapshot, undo, validateEdit, totalLength, segLen, fpsOf, round };
