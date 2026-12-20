// Archive: when a video is done, put everything on the archive drive.
//
//   footage   the whole footage folder (card structure, sidecar files and all) is copied
//             to the archive drive's footage folder (e.g. E:\0 - Footage\<same shoot name>). If it's already there,
//             identical files are skipped.
//   project   the project folder (script, music, thumbnails, exports, project.json) is
//             copied to <archive>\_Master Backup\<same path as on the master drive>.
//             The .iapyx cache is left out: it's rebuilt from the rest.
//
// Every copied file is checked with SHA-256 against its source. Nothing is ever deleted.
// Footage is never overwritten: if a different file already sits at a footage
// destination, it's reported and left alone. The project backup is updated when the
// project changed since the last archive.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const low = p => path.resolve(p).toLowerCase();
const under = (p, root) => !!root && (low(p) + path.sep).startsWith(low(root).replace(/[\\/]+$/, '') + path.sep);

function listFiles(dir, skip = () => false) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (skip(p, e)) continue;
      if (e.isDirectory()) stack.push(p); else if (e.isFile()) out.push(p);
    }
  }
  return out.sort();
}

function today() { return new Date().toISOString().slice(0, 10); }

// Where things will go, and what's already there. No files are touched.
function plan(dir, p, s) {
  const archive = s.archiveRoot;
  if (!archive) throw new Error('Set the archive drive in Setup first (e.g. E:\\).');
  if (!fs.existsSync(archive)) throw new Error(`The archive drive ${archive} isn't connected.`);
  const jobs = [];

  const ff = p.footageFolder;
  let footageDest = null;
  if (ff && fs.existsSync(ff)) {
    if (under(ff, archive)) footageDest = ff; // footage already lives on the archive drive
    else {
      const root = (s.footageRoots || []).find(r => under(ff, r) && !under(r, archive));
      const relPath = root ? path.relative(root, ff) : (/^\d{4}-\d{2}-\d{2}/.test(path.basename(ff)) ? path.basename(ff) : `${today()} ${p.name}`);
      // the archive drive's own footage folder (e.g. E:\0 - Footage), else <archive>\Footage
      const archFootage = (s.footageRoots || []).find(r => under(r, archive)) || path.join(archive, 'Footage');
      footageDest = path.join(archFootage, relPath);
      for (const f of listFiles(ff)) jobs.push({ kind: 'footage', src: f, dest: path.join(footageDest, path.relative(ff, f)) });
    }
  }

  const master = s.masterRoot;
  const projRel = master && under(dir, master) ? path.relative(master, dir) : path.join('Iapyx Create', path.basename(dir));
  const projectDest = path.join(archive, '_Master Backup', projRel);
  const skip = (q, e) => e.name === '.iapyx' || e.name.endsWith('.tmp') || e.name.endsWith('.part.mp4');
  for (const f of listFiles(dir, skip)) jobs.push({ kind: 'project', src: f, dest: path.join(projectDest, path.relative(dir, f)) });
  // songs used from a music folder outside the project are backed up with it, under Music
  for (const m of p.music || []) {
    if (!path.isAbsolute(m.src) || under(m.src, dir) || !fs.existsSync(m.src)) continue;
    jobs.push({ kind: 'project', src: m.src, dest: path.join(projectDest, 'Music', p.musicFolder && under(m.src, p.musicFolder) ? path.relative(p.musicFolder, m.src) : path.basename(m.src)) });
  }

  let bytes = 0;
  for (const j of jobs) {
    const st = fs.statSync(j.src);
    j.size = st.size;
    if (!fs.existsSync(j.dest)) { j.state = 'copy'; bytes += j.size; continue; }
    const d = fs.statSync(j.dest);
    const same = d.size === j.size;
    // The project backup follows the project: a newer project file replaces its older
    // backup copy. Footage is never replaced.
    if (j.kind === 'project' && (!same || st.mtimeMs > d.mtimeMs + 2000)) { j.state = 'copy'; j.replace = true; bytes += j.size; }
    else j.state = same ? 'there' : 'conflict';
  }
  return {
    footageFolder: ff, footageDest, footageOnArchive: !!ff && under(ff, archive), projectDest,
    toCopy: jobs.filter(j => j.state === 'copy').length, updates: jobs.filter(j => j.replace).length, already: jobs.filter(j => j.state === 'there').length,
    conflicts: jobs.filter(j => j.state === 'conflict').map(j => j.dest), bytes, jobs
  };
}

function sha256(file, onBytes) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(file, { highWaterMark: 4 << 20 });
    st.on('data', d => { h.update(d); if (onBytes) onBytes(d.length); });
    st.on('error', reject);
    st.on('end', () => resolve(h.digest('hex')));
  });
}

function copyFile(src, dest, onBytes, isCancelled) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.copying';
    const r = fs.createReadStream(src, { highWaterMark: 8 << 20 });
    const w = fs.createWriteStream(tmp);
    const h = crypto.createHash('sha256');
    r.on('data', d => { h.update(d); onBytes(d.length); if (isCancelled()) r.destroy(new Error('Cancelled')); });
    r.on('error', e => { w.destroy(); try { fs.unlinkSync(tmp); } catch { /* partial copy only */ } reject(e); });
    w.on('error', reject);
    w.on('finish', () => {
      fs.renameSync(tmp, dest);
      const st = fs.statSync(src);
      fs.utimesSync(dest, st.atime, st.mtime);
      resolve(h.digest('hex'));
    });
    r.pipe(w);
  });
}

async function run(dir, p, s, { onProgress = () => {}, isCancelled = () => false } = {}) {
  const pl = plan(dir, p, s);
  const todo = pl.jobs.filter(j => j.state === 'copy');
  const total = todo.reduce((a, j) => a + j.size, 0) * 2 || 1; // copy + verify read
  let moved = 0, copied = 0;
  const failed = [];
  for (const j of todo) {
    if (isCancelled()) throw new Error('Cancelled');
    onProgress({ stage: `Archiving ${path.basename(j.src)} (${copied + 1}/${todo.length})`, pct: moved / total });
    const tick = n => { moved += n; onProgress({ pct: moved / total }); };
    const a = await copyFile(j.src, j.dest, tick, isCancelled);
    onProgress({ stage: `Checking ${path.basename(j.src)}` });
    const b = await sha256(j.dest, tick);
    if (a !== b) failed.push(j.dest); else copied++;
  }
  const shoots = path.join(dir, 'shoots.txt');
  if (pl.footageFolder) {
    const line = `${pl.footageFolder}${pl.footageDest && pl.footageDest !== pl.footageFolder ? `  (archived to ${pl.footageDest})` : ''}`;
    const old = fs.existsSync(shoots) ? fs.readFileSync(shoots, 'utf8') : '';
    if (!old.includes(pl.footageFolder)) fs.appendFileSync(shoots, line + '\n');
  }
  const result = { at: new Date().toISOString(), footageDest: pl.footageDest, projectDest: pl.projectDest, copied, already: pl.already, conflicts: pl.conflicts, failed };
  fs.appendFileSync(path.join(dir, 'archive-log.txt'),
    `${result.at}  copied and verified ${copied}, already there ${pl.already}, conflicts ${pl.conflicts.length}, failed ${failed.length}\n  footage -> ${pl.footageDest || '(none)'}\n  project -> ${pl.projectDest}\n` +
    pl.conflicts.map(c => `  left alone (different file already there): ${c}\n`).join('') + failed.map(c => `  CHECK FAILED: ${c}\n`).join(''));
  // the log and shoots.txt changed after the copy: bring the backup's copies up to date too
  for (const f of ['archive-log.txt', 'shoots.txt']) if (fs.existsSync(path.join(dir, f))) {
    fs.mkdirSync(pl.projectDest, { recursive: true });
    fs.copyFileSync(path.join(dir, f), path.join(pl.projectDest, f));
  }
  return result;
}

module.exports = { plan, run, under };
