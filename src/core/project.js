// A project is a plain folder you can open in Explorer, Git, or Claude Code:
//
//   <project>/
//     project.json    timeline, overlays, music, fundraiser card, export profile
//     library.json    every clip/photo/audio file found in the linked shoot folders
//     script.md       the script / outline
//     description.md  YouTube description, chapters, links
//     CLAUDE.md       tells Claude Code how these files work
//     assets/         generated music, generated video, images you add
//     exports/        finished renders
//     .iapyx/         thumbnails, proxies, transcripts, render scratch (safe to delete)
//
// Footage stays where it is (e.g. D:\Footage\<date> <shoot>\<camera>). The
// project only stores paths to it. Nothing in this app deletes or moves footage.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const media = require('./media');

const CLAUDE_MD = fs.readFileSync(path.join(__dirname, 'project-claude.md'), 'utf8');

const id = s => crypto.createHash('sha1').update(String(s).toLowerCase()).digest('hex').slice(0, 10);
const TEXT_FILES = ['brief.md', 'script.md', 'shotlist.md', 'feedback.md', 'description.md'];
const newId = () => crypto.randomBytes(4).toString('hex');

function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } }
function writeJson(f, data) {
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}

function emptyProject(name) {
  return {
    version: 1,
    name,
    profile: 'YouTube (16:9 1080p)',
    sources: [],
    timeline: { video: [], overlays: [], music: [], voice: [] },
    titles: [], thumbnail: '', playlist: [],
    captions: { enabled: false, mode: 'sidecar' },
    fundraiser: {
      enabled: false,
      title: 'Support the cause',
      url: '',
      note: '',
      showQr: true,
      placement: 'end',      // 'end' = end card appended to the video, 'overlay' = corner card during the video
      at: 0, duration: 8      // used when placement = 'overlay'
    }
  };
}

function create(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const pj = path.join(dir, 'project.json');
  if (fs.existsSync(pj)) return open(dir);
  writeJson(pj, emptyProject(name || path.basename(dir)));
  ensureLayout(dir);
  return open(dir);
}

function ensureLayout(dir) {
  for (const d of ['assets/music', 'assets/generated', 'assets/images', 'assets/voiceover', 'assets/thumbnails', 'exports', '.iapyx/thumbs', '.iapyx/proxies', '.iapyx/transcripts', '.iapyx/work']) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
  }
  const write = (f, s) => { const p = path.join(dir, f); if (!fs.existsSync(p)) fs.writeFileSync(p, s); };
  write('CLAUDE.md', CLAUDE_MD);
  write('script.md', '# Script\n\n## Hook\n\n## Story\n\n## Ending\n');
  write('description.md', '');
  write('brief.md', '# Brief\n\n## Title ideas\n\n## Thumbnail ideas\n\n## Music references and vibe\n\n');
  write('shotlist.md', '# Shot list\n\n- [ ] \n');
  write('feedback.md', '# Premiere feedback\n\n');
  write('library.json', '[]');
}

function open(dir) {
  const pj = path.join(dir, 'project.json');
  if (!fs.existsSync(pj)) throw new Error('No project.json in ' + dir);
  ensureLayout(dir);
  const project = { ...emptyProject(path.basename(dir)), ...readJson(pj, {}) };
  project.timeline = { video: [], overlays: [], music: [], voice: [], ...(project.timeline || {}) };
  const docs = Object.fromEntries(TEXT_FILES.map(f => [f, read(dir, f)]));
  return { dir, project, library: readJson(path.join(dir, 'library.json'), []), docs };
}

function read(dir, f) { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } }

function save(dir, project) { writeJson(path.join(dir, 'project.json'), project); return project; }
function saveText(dir, name, text) {
  if (!TEXT_FILES.includes(name)) throw new Error('Not an editable text file: ' + name);
  fs.writeFileSync(path.join(dir, name), text);
}
function saveLibrary(dir, lib) { writeJson(path.join(dir, 'library.json'), lib); return lib; }

// Scan every linked source folder plus assets/, probe new files, make thumbnails.
async function scan(dir, onProgress) {
  const { project, library } = open(dir);
  const byPath = new Map(library.map(c => [c.path.toLowerCase(), c]));
  const roots = [...project.sources, path.join(dir, 'assets')];
  const files = roots.flatMap(r => fs.existsSync(r) ? media.walk(r).map(f => ({ f, root: r })) : []);
  const out = [];
  let i = 0;
  for (const { f, root } of files) {
    i++;
    const existing = byPath.get(f.toLowerCase());
    if (existing && existing.size === safeSize(f)) { out.push(existing); continue; }
    if (onProgress) onProgress({ i, n: files.length, file: f });
    const kind = media.kindOf(f);
    const item = {
      id: id(f), path: f, kind, source: root, folder: path.relative(root, path.dirname(f)) || '.',
      name: path.basename(f), size: safeSize(f), rating: 0, tags: [], note: '',
      ...(existing ? { rating: existing.rating, tags: existing.tags, note: existing.note } : {})
    };
    try {
      if (kind !== 'image') Object.assign(item, await media.probe(f));
      if (item.kind === 'video' && !item.width && item.hasAudio) item.kind = 'audio'; // e.g. .webm voice takes
      else Object.assign(item, { duration: 5 });
      if (item.kind !== 'audio') {
        const thumb = path.join(dir, '.iapyx', 'thumbs', item.id + '.jpg');
        await media.thumbnail(f, thumb, Math.min(1, (item.duration || 2) / 2));
        item.thumb = thumb;
      }
    } catch (e) { item.error = String(e.message).slice(0, 300); }
    out.push(item);
  }
  saveLibrary(dir, out);
  return out;
}

function safeSize(f) { try { return fs.statSync(f).size; } catch { return 0; } }

// Recent projects list lives next to settings.
function recents(file, add) {
  let list = readJson(file, []);
  if (add) { list = [add, ...list.filter(p => p !== add)].slice(0, 12); writeJson(file, list); }
  return list.filter(p => fs.existsSync(path.join(p, 'project.json')));
}

// Find shoot folders under the footage roots: <root>\<shoot>
function listShoots(roots) {
  const shoots = [];
  for (const r of roots) {
    let entries = [];
    try { entries = fs.readdirSync(r, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('$') && !e.name.startsWith('.')) shoots.push({ root: r, name: e.name, path: path.join(r, e.name) });
  }
  return shoots.sort((a, b) => b.name.localeCompare(a.name));
}

module.exports = { TEXT_FILES, create, open, save, saveText, saveLibrary, scan, recents, listShoots, newId, id };
