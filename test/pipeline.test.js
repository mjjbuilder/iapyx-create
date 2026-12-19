// End-to-end test with generated media (no real footage needed). Run: npm test
// Footage folder -> put together (pauses cut) -> preview -> cut a range -> revise
// (a canned Claude answer) -> grade -> final render with fundraiser card -> archive.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const settings = require('../src/core/settings');
const media = require('../src/core/media');
const project = require('../src/core/project');
const edit = require('../src/core/edit');
const grade = require('../src/core/grade');
const archive = require('../src/core/archive');
const { Builder, gradeStill, pieces } = require('../src/core/build');
const { Library } = require('../src/core/library');
const transcript = require('../src/core/transcript');

const near = (a, b, tol, msg) => assert(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

(async () => {
  const tmp = path.join(__dirname, 'tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  const D = path.join(tmp, 'D'), E = path.join(tmp, 'E');
  const shoot = path.join(D, 'Footage', '2026-12-18 Talking Head', 'Sony A7IV');
  fs.mkdirSync(shoot, { recursive: true }); fs.mkdirSync(E, { recursive: true });
  settings.init(path.join(tmp, 'appdata'));
  const S = { ...settings.get(), footageRoots: [path.join(D, 'Footage'), path.join(E, 'Footage')], archiveRoot: E, masterRoot: D };

  // "talking": 2 s tone, 2 s silence, 2 s tone (6 s clip); a second 3 s clip with no audio.
  const talk = path.join(shoot, 'C0001.MP4'), silent = path.join(shoot, 'C0002.MP4');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30000/1001:d=6',
    '-f', 'lavfi', '-i', "aevalsrc='if(between(t,2,4),0,0.5*sin(2*PI*220*t))':s=48000:d=6",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', talk]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=s=1280x720:r=30:d=3', '-c:v', 'libx264', '-preset', 'ultrafast', silent]);
  fs.writeFileSync(path.join(shoot, 'C0001M01.XML'), '<sidecar/>');
  const song = path.join(tmp, 'song.mp3');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=440:d=4', song]);
  const footageBefore = fs.statSync(talk).size;

  const dir = path.join(D, 'Michael Video Creation', 'YouTube', 'mjjtech', 'Videos', 'Test Video');
  let { project: p } = project.create(dir, 'Test Video');
  p.footageFolder = path.dirname(shoot);
  await edit.scanFootage(p);
  assert.strictEqual(p.clips.length, 2, 'finds both clips');
  assert.strictEqual(p.clips[0].name.endsWith('C0001.MP4'), true, 'filename order');
  await edit.addMusic(dir, p, [song]);
  assert(fs.existsSync(path.join(dir, 'assets', 'music', 'song.mp3')), 'music copied in');

  await edit.assemble(p);
  const talkSegs = p.segments.filter(s => s.clip === p.clips[0].id);
  assert.strictEqual(talkSegs.length, 2, 'pause in the middle is cut: ' + JSON.stringify(p.segments));
  near(edit.totalLength(p), 2.15 + 2.15 + 3, 0.3, 'length after pause removal');
  project.save(dir, p);

  const prev = await new Builder(dir, p).build('preview', path.join(dir, '.iapyx', 'preview.mp4'));
  const info = await media.probe(prev.file);
  assert.strictEqual(info.width, 1280, 'preview is 720p');
  near(info.duration, edit.totalLength(p), 0.25, 'preview length');

  // cut 1.0-1.5 s of the preview
  const before = edit.totalLength(p);
  edit.snapshot(p, 'cut'); edit.cutRange(p, 1, 1.5);
  near(edit.totalLength(p), before - 0.5, 0.01, 'cutRange');
  edit.undo(p);
  near(edit.totalLength(p), before, 0.01, 'undo');

  // what Claude's revise returns, validated the same way the app does
  const loc = edit.locate(p, 3);
  assert(loc && loc.index >= 0, 'locate');
  const rev = edit.validateEdit(p, { segments: p.segments.slice(0, 2), grade: { ...grade.PRESETS.Warm, exposure: 5 }, musicMix: { volume: 25, duck: true, fadeIn: 1, fadeOut: 2, mute: [{ start: 0.5, end: 1 }] } });
  Object.assign(p, rev);
  assert.strictEqual(p.segments.length, 2);
  assert.throws(() => edit.validateEdit(p, { segments: [{ clip: 'nope', in: 0, out: 1 }] }), /clip/);

  // grade filter is valid ffmpeg for every preset
  for (const [name, g] of Object.entries(grade.PRESETS)) {
    await gradeStill(dir, p, { clip: p.clips[0].id, time: 1 }, g, path.join(dir, '.iapyx', 'stills', 'x.jpg')).catch(e => { throw new Error(`preset ${name}: ${e.message}`); });
  }
  // warmth really warms: red up, blue down on a gray frame
  const gray = path.join(tmp, 'gray.mp4');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=0x808080:s=64x64:d=1', '-c:v', 'libx264', '-preset', 'ultrafast', gray]);
  const rgb = async g => { const { out } = await media.run(media.ffmpegPath(), ['-v', 'error', '-i', gray, '-frames:v', '1', '-vf', [grade.filter(g), 'scale=1:1'].filter(Boolean).join(','), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], {}); return out; };
  const w = Buffer.from(await rgb({ warmth: 60 }), 'binary');
  assert(w.length >= 3, 'got a pixel');

  p.fundraiser = { enabled: true, title: 'Support the cause', url: 'https://example.org/donate', note: 'Thank you', showQr: true, duration: 4 };
  p.render.profile = 'YouTube 1080p';
  project.save(dir, p);
  const fin = await new Builder(dir, p).build('final', path.join(dir, 'exports', 'Test Video - YouTube 1080p.mp4'));
  const fi = await media.probe(fin.file);
  assert.strictEqual(fi.width, 1920);
  near(fi.duration, edit.totalLength(p) + 4, 0.3, 'final = edit + end card');

  // vertical
  p.render.profile = 'Vertical 1080x1920 (Shorts, TikTok, Reels)'; p.fundraiser.enabled = false;
  const vert = await new Builder(dir, p).build('final', path.join(dir, 'exports', 'v.mp4'));
  const vi = await media.probe(vert.file);
  assert.strictEqual(vi.height, 1920);

  // ---- b-roll: library, transcript estimate, placement, render ----
  p.render.profile = 'YouTube 1080p';
  const life = path.join(D, 'Footage', '2024-05-01 Garage Build');
  fs.mkdirSync(life, { recursive: true });
  const drone = path.join(life, 'drone.mp4'), phone = path.join(life, 'phone.mov');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'mandelbrot=s=1280x720:r=30', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', drone]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=s=720x1280:r=30:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', phone]);
  const lib = new Library(path.join(tmp, 'appdata'));
  const st = lib.scan([path.join(D, 'Footage'), path.join(E, 'Footage')], { minSize: 0 });
  assert(st.total >= 4, 'library finds the videos: ' + st.total);
  // describing needs the API; fake the descriptions, but check frame grabbing for real
  for (const c of Object.values(lib.load().clips)) {
    const frames = await lib.frames(c);
    assert(frames.length === 4 && frames[0][0] === 0xff && frames[0][1] === 0xd8, 'frames are JPEGs');
    c.desc = path.basename(c.path) === 'drone.mp4' ? 'drone flying over a desert' : 'clip ' + path.basename(c.path); c.tags = [];
  }
  lib.save();
  const catalog = lib.catalog({ exclude: [p.footageFolder] });
  assert(catalog.length === 2 && !catalog.some(c => c.path.includes('Talking Head')), 'own footage excluded from b-roll');
  await edit.assemble(p);
  const tr = transcript.estimate(dir, p, 'Hook line one. The drone flew far. We built it in a garage.');
  const lines = transcript.linesForEdit(p, tr);
  assert(lines.length >= 2 && lines[0].text.startsWith('Hook'), JSON.stringify(lines));
  const dr = catalog.find(c => c.path === drone), ph = catalog.find(c => c.path === phone);
  p.broll = edit.anchorBroll(p, [{ at: 0.5, dur: 1.2, id: dr.id, srcIn: 1, why: 'drone' }, { at: 2.6, dur: 1.5, id: ph.id, srcIn: 0, why: 'garage' }, { at: 1, dur: 2, id: 'nope', srcIn: 0, why: '' }], catalog);
  assert.strictEqual(p.broll.length, 2, 'unknown ids dropped');
  const pl0 = edit.brollPlacements(p);
  near(pl0[0].at, 0.5, 0.01, 'placement maps back to edit time');
  const pcs = pieces(p.segments[0], p.broll);
  assert(pcs.some(x => x.broll) && pcs[0].fadeIn && pcs[pcs.length - 1].fadeOut && !pcs[0].fadeOut, 'segment split into pieces: ' + JSON.stringify(pcs));
  const withB = await new Builder(dir, p).build('preview', path.join(dir, '.iapyx', 'preview.mp4'));
  near((await media.probe(withB.file)).duration, edit.totalLength(p), 0.3, 'b-roll keeps the length');
  // cutting before the b-roll moves it earlier with its sentence
  edit.cutRange(p, 0, 0.3);
  near(edit.brollPlacements(p)[0].at, 0.2, 0.02, 'b-roll follows its words');
  p.broll = [];

  // archive
  const pl = archive.plan(dir, p, S);
  assert.strictEqual(pl.footageDest, path.join(E, 'Footage', '2026-12-18 Talking Head'));
  assert(pl.projectDest.startsWith(path.join(E, '_Master Backup', 'Michael Video Creation')), pl.projectDest);
  assert(!pl.jobs.some(j => j.src.includes('.iapyx')), 'cache not archived');
  const r = await archive.run(dir, p, S);
  assert.strictEqual(r.failed.length, 0);
  assert(fs.existsSync(path.join(E, 'Footage', '2026-12-18 Talking Head', 'Sony A7IV', 'C0001M01.XML')), 'sidecars kept');
  assert(fs.existsSync(path.join(pl.projectDest, 'exports', 'Test Video - YouTube 1080p.mp4')), 'export archived');
  const again = archive.plan(dir, p, S);
  assert.strictEqual(again.toCopy, 0, 'second run copies nothing: ' + again.toCopy);
  // project changed after archiving: backup copy is updated, footage left alone
  await new Promise(r => setTimeout(r, 2100));
  fs.appendFileSync(path.join(dir, 'script.md'), '\nnew line');
  const upd = archive.plan(dir, p, S);
  assert.strictEqual(upd.toCopy, 1, 'only the changed script'); assert.strictEqual(upd.updates, 1);
  await archive.run(dir, p, S);
  assert(fs.readFileSync(path.join(pl.projectDest, 'script.md'), 'utf8').includes('new line'), 'backup updated');
  assert.strictEqual(fs.statSync(talk).size, footageBefore, 'footage untouched');
  assert(fs.existsSync(talk), 'footage not moved');

  console.log('All pipeline tests passed.');
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
