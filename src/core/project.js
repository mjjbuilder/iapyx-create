// A project is a plain folder:
//
//   <project>/
//     project.json    title, thumbnail framing, footage folder, clips, music, the edit,
//                     color grade, review notes, fundraiser card, render settings
//     script.md       the script
//     brief.md        notes on the idea, title and thumbnail
//     assets/music    your music files (copied in, originals untouched)
//     assets/thumbnails  thumbnail images
//     exports/        finished renders and thumbnails
//     .iapyx/         preview, render cache, stills (safe to delete; rebuilt when needed)
//
// Footage stays where it is. The project only stores paths to it, and nothing in this
// app moves, renames or deletes footage.
const fs = require('fs');
const path = require('path');

const TEXT_FILES = ['brief.md', 'script.md', 'description.md'];

function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } }
function writeJson(f, data) {
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}

function emptyProject(name) {
  return {
    version: 2,
    name,
    workingTitle: '',
    thumbnail: '',
    footageFolder: '', musicFolder: '',
    inserts: [],          // layer 3 full-screen runs after the talking: [{id, name, source, folder, query, items, song, songIn, fit, per}]
    clips: [],            // [{id, src, name, duration, width, height, fps, hasAudio, created}]
    music: [],            // [{src (relative), name, duration}]
    cut: { removePauses: true, pickTakes: true, noiseDb: -35, minPause: 0.6, pad: 0.15 },
    segments: [],         // the edit: [{clip, in, out}]
    musicPlan: [],        // the score: songs placed on the edit (see edit.js); empty = playlist looped under everything
    broll: [],            // cutaways over the voice: [{clip, t, dur, src, srcIn, why}] (see edit.js)
    grade: {},
    musicMix: { volume: 18, duck: true, fadeIn: 1.5, fadeOut: 3, mute: [] },
    notes: [],            // [{id, t, end?, text, at, revision, resolvedIn?, reply?}]
    revision: 0,
    history: [],
    previewRevision: -1,
    render: { profile: 'YouTube 1080p' },
    fundraiser: { enabled: false, title: 'Support the cause', url: '', note: '', showQr: true, duration: 8 },
    archived: null
  };
}

function ensureLayout(dir) {
  for (const d of ['assets/music', 'assets/thumbnails', 'exports', '.iapyx']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const write = (f, s) => { const p = path.join(dir, f); if (!fs.existsSync(p)) fs.writeFileSync(p, s); };
  write('script.md', '# Script\n\n## Hook\n\n## Story\n\n## Ending\n');
  write('brief.md', '');
  write('description.md', '');
}

function create(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const pj = path.join(dir, 'project.json');
  if (!fs.existsSync(pj)) writeJson(pj, emptyProject(name || path.basename(dir)));
  return open(dir);
}

function open(dir) {
  const pj = path.join(dir, 'project.json');
  if (!fs.existsSync(pj)) throw new Error('No project.json in ' + dir);
  ensureLayout(dir);
  const saved = readJson(pj, {});
  const b = emptyProject(path.basename(dir));
  const project = { ...b, ...saved,
    cut: { ...b.cut, ...saved.cut }, musicMix: { ...b.musicMix, ...saved.musicMix },
    render: { ...b.render, ...saved.render }, fundraiser: { ...b.fundraiser, ...saved.fundraiser } };
  // Projects from the older 10-stage app: keep title, thumbnail, script and fundraiser;
  // bring its music playlist across.
  if (!saved.music && Array.isArray(saved.playlist)) {
    project.music = saved.playlist.filter(t => t.src && fs.existsSync(path.isAbsolute(t.src) ? t.src : path.join(dir, t.src)))
      .map(t => ({ src: t.src, name: t.label || t.title || path.basename(t.src), duration: t.duration || 0 }));
  }
  // the short-lived photo montage becomes a layer 3 insert
  if (saved.montage && !saved.inserts) {
    const m = saved.montage;
    if ((m.photos || []).length) project.inserts = [{ id: 'ins1', name: 'Photos with a song', source: m.source || 'folder', folder: m.folder || '', query: m.query || '', items: m.photos, song: m.song || '', songIn: +m.songIn || 0, fit: m.fit !== false, per: +m.perPhoto || 3, off: !m.enabled }];
  }
  delete project.montage;
  if (!Array.isArray(project.inserts)) project.inserts = [];
  if (!PROFILE_NAMES.includes(project.render.profile)) project.render.profile = 'YouTube 1080p';
  const docs = Object.fromEntries(TEXT_FILES.map(f => [f, read(dir, f)]));
  return { dir, project, docs };
}
const PROFILE_NAMES = ['YouTube 1080p', 'YouTube 4K', 'Vertical 1080x1920 (Shorts, TikTok, Reels)'];

function read(dir, f) { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } }
function save(dir, project) { writeJson(path.join(dir, 'project.json'), project); return project; }
function saveText(dir, name, text) {
  if (!TEXT_FILES.includes(name)) throw new Error('Not an editable text file: ' + name);
  fs.writeFileSync(path.join(dir, name), text);
}

function recents(file, add) {
  let list = readJson(file, []);
  if (add) { list = [add, ...list.filter(p => p !== add)].slice(0, 12); writeJson(file, list); }
  return list.filter(p => fs.existsSync(path.join(p, 'project.json')));
}

module.exports = { TEXT_FILES, create, open, save, saveText, recents, emptyProject, readJson, writeJson };
