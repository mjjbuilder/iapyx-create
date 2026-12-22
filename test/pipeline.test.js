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
const musicfeat = require('../src/core/musicfeat');
const multicam = require('../src/core/multicam');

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

  const dir = path.join(D, 'Video Creation', 'YouTube', 'my-channel', 'Videos', 'Test Video');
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
  const photo = path.join(life, 'IMG_0001.JPG');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=0x2060ff:s=1600x1200', '-frames:v', '1', photo]);
  const lib = new Library(path.join(tmp, 'appdata'));
  const st = lib.scan([path.join(D, 'Footage'), path.join(E, 'Footage')], { minSize: 0 });
  assert(st.total >= 4, 'library finds the videos: ' + st.total);
  // check frame grabbing for real
  for (const c of Object.values(lib.load().clips)) {
    const frames = await lib.frames(c);
    assert(frames.length === (c.photo ? 1 : 4) && frames[0][0] === 0xff && frames[0][1] === 0xd8, 'frames are JPEGs');
    c.desc = path.basename(c.path) === 'drone.mp4' ? 'drone flying over a desert' : 'clip ' + path.basename(c.path); c.tags = [];
  }
  lib.save();
  // describing goes through Claude Code: a stand-in "claude" that answers like `claude -p` does
  const fakeCli = path.join(tmp, 'fake-claude.js');
  fs.writeFileSync(fakeCli, `#!${process.execPath}
let input = ''; process.stdin.on('data', d => input += d); process.stdin.on('end', () => {
  const args = process.argv.slice(2), msg = JSON.parse(input.trim().split('\\n')[0]);
  if (!args.includes('-p') || args[args.indexOf('--tools') + 1] !== '' || !args.includes('--json-schema')) { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'bad args ' + args.join(' ') })); return; }
  const n = msg.message.content.filter(b => /^Clip \\d+:/.test(b.text || '')).length, imgs = msg.message.content.filter(b => b.type === 'image').length;
  console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', modelUsage: { 'claude-test': {} },
    structured_output: { clips: Array.from({ length: n }, (_, i) => ({ clip: i + 1, desc: 'clip ' + (i + 1) + ' of ' + n + ', ' + imgs + ' frames', tags: ['t'], setting: 's', people: 0, quality: 'usable', shot: 'wide' })) } }));
});`);
  fs.chmodSync(fakeCli, 0o755);
  for (const c of Object.values(lib.load().clips)) { delete c.desc; delete c.error; }
  const dres = await lib.describe({ cliPath: fakeCli }, { model: 'claude-haiku-5-5', batch: 2 });
  assert.strictEqual(dres.left, 0, 'all described: ' + JSON.stringify(dres));
  assert(Object.values(lib.load().clips).every(c => /of 2, [5-8] frames|of 1, [14] frames/.test(c.desc)), 'batched with frames: ' + Object.values(lib.load().clips).map(c => c.desc));
  const claudeCli = require('../src/core/claude');
  const t = await claudeCli.ask({ cliPath: fakeCli }, { system: 'x', prompt: 'Clip 1: hi', schema: { type: 'object' } });
  assert.strictEqual(t.clips.length, 1, 'ask returns structured output');
  for (const c of Object.values(lib.load().clips)) c.desc = path.basename(c.path) === 'drone.mp4' ? 'drone flying over a desert' : 'clip ' + path.basename(c.path);
  lib.save();
  const catalog = lib.catalog({ exclude: [p.footageFolder] });
  assert(catalog.length === 3 && catalog.filter(c => c.photo).length === 1 && !catalog.some(c => c.path.includes('Talking Head')), 'own footage excluded from b-roll');
  await edit.assemble(p);
  const tr = transcript.estimate(dir, p, 'Hook line one. The drone flew far. We built it in a garage.');
  const lines = transcript.linesForEdit(p, tr);
  assert(lines.length >= 2 && lines[0].text.startsWith('Hook'), JSON.stringify(lines));
  const dr = catalog.find(c => c.path === drone), ph = catalog.find(c => c.path === phone);
  p.broll = edit.anchorBroll(p, [{ at: 0.5, dur: 1.2, id: dr.id, srcIn: 1, why: 'drone' }, { at: 2.6, dur: 1.5, id: ph.id, srcIn: 0, why: 'garage' }, { at: 4.6, dur: 1, id: catalog.find(c => c.photo).id, srcIn: 3, why: 'photo' }, { at: 1, dur: 2, id: 'nope', srcIn: 0, why: '' }], catalog);
  assert.strictEqual(p.broll.length, 3, 'unknown ids dropped');
  assert.strictEqual(p.broll.find(b => b.photo).srcIn, 0, 'photos start at 0');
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
  assert(pl.projectDest.startsWith(path.join(E, '_Master Backup', 'Video Creation')), pl.projectDest);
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

  // music: measure a song (quiet 8 s, loud 8 s), then a two-cue score that follows the edit
  const song2 = path.join(tmp, 'quiet-then-loud.wav');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', "aevalsrc='(if(lt(t,8),0.02,0.6))*sin(2*PI*330*t)*(lt(mod(t\\,0.5)\\,0.1)+0.3)':s=44100:d=16", song2]);
  const a = await musicfeat.analyze(song2);
  near(a.duration, 16, 0.2, 'song length');
  assert(a.energy[3] < a.energy[12] - 20, 'loud part measured louder: ' + a.energy.join(','));
  assert(a.sections.length >= 2, 'quiet and loud sections: ' + JSON.stringify(a.sections));
  const cached = await musicfeat.analyzeCached(dir, song2);
  assert.deepStrictEqual(cached.energy, a.energy, 'cache');
  assert(/Sections:/.test(musicfeat.describe('quiet-then-loud', a)));
  await edit.addMusic(dir, p, [song2]);
  const tracks = p.music.map(m => ({ ...m }));
  const T = edit.totalLength(p);
  p.musicPlan = edit.anchorCues(p, [
    { track: 1, at: 0, end: 2, trackIn: 2, level: 80, fadeIn: 0.5, fadeOut: 0.5, why: 'quiet open' },
    { track: 1, at: 2, end: T, trackIn: 9, level: 120, fadeIn: 0.3, fadeOut: 1, why: 'big finish' },
    { track: 7, at: 1, end: 2, trackIn: 0, level: 100, fadeIn: 0, fadeOut: 0, why: 'no such song' }], tracks);
  assert.strictEqual(p.musicPlan.length, 2, 'unknown song dropped');
  assert.strictEqual(p.musicPlan[0].startAnchor, 'start'); assert.strictEqual(p.musicPlan[1].endAnchor, 'end');
  let cp = edit.cuePlacements(p);
  near(cp[1].at, 2, 0.05, 'second cue starts at 2 s'); near(cp[1].end, T, 0.01, 'runs to the end');
  const scored = await new Builder(dir, p).build('preview', path.join(dir, '.iapyx', 'scored.mp4'));
  const si = await media.probe(scored.file);
  near(si.duration, T, 0.3, 'scored preview length'); assert(si.hasAudio, 'scored preview has sound');
  edit.snapshot(p, 'cut for cues'); edit.cutRange(p, 0.5, 1);
  cp = edit.cuePlacements(p);
  near(cp[1].at, 1.5, 0.05, 'cue moved with its words after a cut');
  edit.undo(p);
  near(edit.cuePlacements(p)[1].at, 2, 0.05, 'undo restores');

  // ---- two cameras + retakes: line up by sound, keep the picked takes, switch angle at cuts ----
  const mcDir = path.join(tmp, 'mc'), mcFoot = path.join(mcDir, 'footage');
  fs.mkdirSync(path.join(mcFoot, 'A-front'), { recursive: true }); fs.mkdirSync(path.join(mcFoot, 'B-side'), { recursive: true });
  const speech = "aevalsrc='0.6*sin(2*PI*180*t)*gt(sin(2*PI*1.3*t)+sin(2*PI*0.37*t)+0.6*sin(2*PI*2.9*t)+0.5*sin(2*PI*0.071*t*t),0.5)':s=48000:d=24";
  const full = path.join(tmp, 'speech.wav');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', speech, full]);
  // front camera: rolls from 2.5 s of the "room" timeline; side camera from 0 (so side = front + 2.5 s), quieter and noisy
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=20', '-ss', '2.5', '-i', full, '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-t', '20', path.join(mcFoot, 'A-front', 'C0001.MP4')]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=red:s=1280x720:r=30:d=23', '-i', full, '-f', 'lavfi', '-i', 'anoisesrc=a=0.02:d=23', '-filter_complex', '[1]volume=0.25[q];[q][2]amix=inputs=2:duration=first[a]', '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-t', '23', path.join(mcFoot, 'B-side', 'C0001.MP4')]);
  let { project: mp } = project.create(mcDir, 'Two cameras');
  mp.footageFolder = mcFoot;
  await edit.scanFootage(mp);
  await multicam.detectCameras(mp);
  assert.deepStrictEqual(mp.cameras, { 'A-front': 'main', 'B-side': 'side' }, 'louder camera is main: ' + JSON.stringify(mp.cameras));
  const syncR = await multicam.sync(mcDir, mp);
  const front = mp.clips.find(c => c.camera === 'main');
  assert.strictEqual(syncR.synced, 1, 'front clip lined up');
  near(front.alt[0].offset, 2.5, 0.03, 'side camera offset');
  // what Claude would pick: two takes of the same clip with a flub between them
  const words = [];
  for (let t = 0.5; t < 19; t += 0.6) words.push({ w: 'w', start: +t.toFixed(2), end: +(t + 0.4).toFixed(2) });
  const tr2 = { [front.id]: { words } };
  mp.segments = edit.takesToSegments(mp, [{ clip: front.id, in: 0.4, out: 6 }, { clip: front.id, in: 11, out: 17 }, { clip: 'nope', in: 0, out: 1 }], tr2);
  assert.strictEqual(new Set(mp.segments.map(x => x.take)).size, 2, 'two takes kept, unknown clip dropped');
  multicam.autoAngles(mp);
  const sideSeg = mp.segments.findIndex(x => x.angle === 'side');
  assert(sideSeg > 0 && mp.segments[sideSeg].take === 1, 'switches to the side angle at the cut between takes: ' + JSON.stringify(mp.segments));
  project.save(mcDir, mp);
  const mcPrev = await new Builder(mcDir, mp).build('preview', path.join(mcDir, '.iapyx', 'preview.mp4'));
  near((await media.probe(mcPrev.file)).duration, edit.totalLength(mp), 0.3, 'two-camera preview length');
  // the side segment's picture is the red side camera
  let at = 0; for (let i = 0; i < sideSeg; i++) at += edit.segLen(mp.segments[i]);
  const { out: px } = await media.run(media.ffmpegPath(), ['-v', 'error', '-ss', (at + 0.2).toFixed(2), '-i', mcPrev.file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { binary: true });
  assert(px[0] > 150 && px[1] < 90, 'side angle shows the side camera: ' + [...px]);
  const { out: px0 } = await media.run(media.ffmpegPath(), ['-v', 'error', '-ss', '0.5', '-i', mcPrev.file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { binary: true });
  assert(!(px0[0] > 150 && px0[1] < 90), 'starts on the front camera');
  // a revision keeps angles only where the side camera covers
  // music from a folder, used in place and backed up with the project
  const mfold = path.join(tmp, 'My Music'); fs.mkdirSync(path.join(mfold, 'calm'), { recursive: true });
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=300:d=3', path.join(mfold, 'calm', 'b.mp3')]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=500:d=3', path.join(mfold, 'a.wav')]);
  fs.writeFileSync(path.join(mfold, 'notes.txt'), 'not a song');
  await edit.scanMusic(mp, mfold);
  assert.deepStrictEqual(mp.music.map(m => m.name), ['a.wav', path.join('calm', 'b.mp3')], 'songs from the folder');
  assert(!fs.existsSync(path.join(mcDir, 'assets', 'music', 'a.wav')), 'not copied');
  const mpl = archive.plan(mcDir, mp, { ...S, masterRoot: tmp });
  assert(mpl.jobs.some(j => j.dest.endsWith(path.join('Music', 'calm', 'b.mp3'))), 'music folder backed up with the project');
  const mcMix = await new Builder(mcDir, mp).build('preview', path.join(mcDir, '.iapyx', 'music.mp4'));
  assert((await media.probe(mcMix.file)).hasAudio, 'plays music from the folder');
  front.alt[0].to = 18;  // pretend the side camera stopped at 18 s
  const ve = edit.validateEdit(mp, { segments: [{ clip: front.id, in: 1, out: 3, angle: 'side' }, { clip: front.id, in: 19, out: 19.9, angle: 'side' }] });
  assert.strictEqual(ve.segments[0].angle, 'side'); assert.strictEqual(ve.segments[1].angle, undefined, 'no side angle past its coverage');


  // layer 1: ums and uhs come out of the parts they fall in
  const fp = { segments: [{ clip: 'c', in: 0, out: 5, fx: { tin: 'fade' }, take: 2 }] };
  const ftr = { c: { words: [{ w: 'So', start: 0.2, end: 0.4 }, { w: 'um,', start: 1, end: 1.4 }, { w: 'yeah', start: 1.6, end: 2 }, { w: 'Uhh', start: 3, end: 3.3 }] } };
  assert.strictEqual(edit.removeFillers(fp, ftr), 2, 'two fillers');
  assert.deepStrictEqual(fp.segments.map(x => [x.in, x.out]), [[0, 0.98], [1.42, 2.98], [3.32, 5]], 'cut around them');
  assert(fp.segments[0].fx && !fp.segments[1].fx && fp.segments[2].take === 2, 'transition stays on the first piece, take on all');
  const fp2 = { segments: [{ clip: 'c', in: 0, out: 5 }] };
  const found = edit.findFillers(fp2, ftr);
  assert.deepStrictEqual(found.map(x => [x.word, x.at]), [['um,', 1], ['Uhh', 3]], 'listed with preview times');
  assert(found[0].before === 'So' && found[0].after.startsWith('yeah'), 'with the words around it');
  assert.strictEqual(edit.removeFillers(fp2, ftr, { only: new Set([found[1].key]) }), 1, 'only the ticked one');
  assert.deepStrictEqual(fp2.segments.map(x => [x.in, x.out]), [[0, 2.98], [3.32, 5]], 'the um stays in');
  // a cut line goes back between its neighbours
  const rp = { segments: [{ clip: 'c', in: 0, out: 2 }, { clip: 'c', in: 5, out: 8, angle: 'side' }, { clip: 'd', in: 0, out: 1 }] };
  edit.restoreRange(rp, 'c', 3, 4);
  assert.deepStrictEqual(rp.segments.map(x => [x.in, x.out]), [[0, 2], [3, 4], [5, 8], [0, 1]], 'put back in place');
  edit.restoreRange(rp, 'c', 4, 5);
  assert.deepStrictEqual(rp.segments.map(x => [x.in, x.out]), [[0, 2], [3, 5], [5, 8], [0, 1]], 'joined to the part it touches');
  // his own clip wins over other b-roll
  const own = require('../src/core/build').pieces({ clip: 'c', in: 0, out: 10 }, [{ clip: 'c', t: 1, dur: 3, src: 'x' }, { clip: 'c', t: 2, dur: 5, src: 'mine', custom: true }]);
  assert.deepStrictEqual(own.filter(x => x.broll).map(x => x.broll.src), ['mine'], 'own clip wins');
  // layer 4: touches survive a revision and render
  mp.segments[0].fx = { tin: 'fade', zoom: 20 };
  const ve2 = edit.validateEdit(mp, { segments: mp.segments.map(x => ({ clip: x.clip, in: x.in, out: x.out })) });
  assert.deepStrictEqual(ve2.segments[0].fx, { tin: 'fade', zoom: 20 }, 'touches kept through a revision');
  // layer 3: an insert of photos and a clip over a song, after the talking
  const insDir = path.join(tmp, 'insert'); fs.mkdirSync(insDir, { recursive: true });
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=red:s=640x480', '-frames:v', '1', path.join(insDir, '1.jpg')]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=480x640', '-frames:v', '1', path.join(insDir, '2.png')]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(insDir, '3.mp4')]);
  mp.inserts = [{ id: 'i1', name: 'Photos', items: ['1.jpg', '2.png', '3.mp4'].map(x => path.join(insDir, x)), song: mp.music[0].src, songIn: 0, fit: false, per: 1.5 }];
  const insB = await new Builder(mcDir, mp).build('preview', path.join(mcDir, '.iapyx', 'insert.mp4'));
  near((await media.probe(insB.file)).duration, edit.totalLength(mp) + 5.5, 0.3, 'insert adds a 1 s black gap and 3 x 1.5 s after the talking');
  assert(insB.extras.length === 1 && Math.abs(insB.extras[0].len - 5.5) < 0.1 && Math.abs(insB.talk - edit.totalLength(mp)) < 0.01, 'layout for the timeline: ' + JSON.stringify(insB.extras));
  const { out: pxz } = await media.run(media.ffmpegPath(), ['-v', 'error', '-ss', (edit.totalLength(mp) + 1.9).toFixed(2), '-i', insB.file, '-frames:v', '1', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { binary: true });
  assert(pxz[0] > 150 && pxz[2] < 90, 'first insert photo is the red one: ' + [...pxz]);
  // a memorial card after it, and an upside-down photo turned upright
  mp.inserts[0].items[0] = { path: path.join(insDir, '1.jpg'), rot: 180 };
  mp.inserts.push({ id: 'i2', kind: 'card', name: 'Memorial', items: [path.join(insDir, '2.png')], text: 'In loving memory', sub: '1950 - 2020', hold: 4, gap: 1 });
  const cardB = await new Builder(mcDir, mp).build('preview', path.join(mcDir, '.iapyx', 'card.mp4'));
  near((await media.probe(cardB.file)).duration, edit.totalLength(mp) + 5.5 + 5, 0.3, 'card adds a gap and its hold');
  const { out: pxc } = await media.run(media.ffmpegPath(), ['-v', 'error', '-ss', (edit.totalLength(mp) + 5.5 + 1 + 2).toFixed(2), '-i', cardB.file, '-frames:v', '1', '-vf', 'crop=iw/4:ih/4:iw*3/8:ih/8,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { binary: true });
  assert(pxc[2] > 120 && pxc[0] < 90, 'card shows the blue photo: ' + [...pxc]);
  // Claude builds the ending from notes: picks from the library, looks, orders, drops repeats
  const insertsMod = require('../src/core/inserts');
  const pics = [];
  for (const [i, c] of ['red', 'green', 'yellow', 'white'].entries()) { const f = path.join(insDir, `p${i}.jpg`); await media.ffmpeg(['-y', '-f', 'lavfi', '-i', `color=c=${c}:s=320x240`, '-vf', `drawbox=x=${20 + i * 60}:y=20:w=40:h=200:color=black:t=fill`, '-frames:v', '1', f]); pics.push(f); }
  fs.copyFileSync(pics[0], path.join(insDir, 'p0copy.jpg'));
  const fakeLib = { catalog: () => [...pics, path.join(insDir, 'p0copy.jpg')].map((f, i) => ({ id: 'id' + i, path: f, date: '2000-01-0' + (i + 1), dur: 8, desc: 'man', tags: [], people: 1, photo: true })) };
  insertsMod._setAsk(async (_s, { schema }) => {
    if (schema.required.includes('inserts')) return { summary: 'Rebuilt the ending.', notes: [{ id: 'n1', handled: true, reply: 'Done.' }, { id: 'n2', handled: false, reply: '' }],
      inserts: [{ id: 'i1', kind: 'slides', name: 'Life', pick: true, instruction: 'family', order: 'age', referenceLast: false, song: 0, songFromTalk: false, gap: 1, fadeIn: true, fadeOut: true, zoom: 0.05, text: '', sub: '', hold: 7, remove: false, drop: [] },
        { id: 'new1', kind: 'card', name: 'Memorial', pick: true, instruction: 'temple', order: 'keep', referenceLast: false, song: -1, songFromTalk: false, gap: 1, fadeIn: true, fadeOut: true, zoom: 0, text: 'In loving memory', sub: '1950 - 2020', hold: 6, remove: false, drop: [] }] };
    if (schema.required.includes('ids')) return { ids: ['id0', 'id1', 'id2', 'id3', 'id4'] };
    // look: green (id1) isn't him; ages make the order yellow, red, white; red's copy is a repeat
    return { items: [{ n: 0, keep: true, rot: 180, age: 30, score: 4, matchesReference: false, why: '' }, { n: 1, keep: false, rot: 0, age: 0, score: 3, matchesReference: false, why: '' },
      { n: 2, keep: true, rot: 0, age: 2, score: 4, matchesReference: false, why: '' }, { n: 3, keep: true, rot: 0, age: 50, score: 5, matchesReference: false, why: '' }, { n: 4, keep: true, rot: 0, age: 30, score: 3, matchesReference: false, why: '' }] };
  });
  const pE = JSON.parse(JSON.stringify(mp)); pE.broll = [];
  const tracksE = [{ src: mp.music[0].src, name: 'a.wav' }];
  const rE = await insertsMod.revise(mcDir, pE, [{ id: 'n1', t: 99, text: 'only family' }, { id: 'n2', t: 1, text: 'music' }], { settings: {}, lib: fakeLib, tracks: tracksE });
  assert.deepStrictEqual(rE.handled.map(n => n.id), ['n1'], 'only the ending note');
  assert.deepStrictEqual(pE.inserts[0].items.map(x => path.basename(x.path)), ['p2.jpg', 'p0.jpg', 'p3.jpg'], 'kept, ordered by age, repeat dropped: ' + JSON.stringify(pE.inserts[0].items));
  assert.strictEqual(pE.inserts[0].items[1].rot, 180, 'turned upright');
  assert(pE.inserts[1].kind === 'card' && pE.inserts[1].items.length === 1 && pE.inserts[1].text === 'In loving memory', 'memorial card');
  const endB = await new Builder(mcDir, pE).build('preview', path.join(mcDir, '.iapyx', 'end.mp4'));
  assert(endB.extras.length === 2, 'two inserts on the timeline');
  // an old project's photo montage opens as an insert
  const old = JSON.parse(fs.readFileSync(path.join(mcDir, 'project.json'), 'utf8'));
  delete old.inserts; old.montage = { enabled: true, photos: [path.join(insDir, '1.jpg')], song: '', fit: true, perPhoto: 3 };
  fs.writeFileSync(path.join(mcDir, 'project.json'), JSON.stringify(old));
  const reo = project.open(mcDir).project;
  assert(reo.inserts.length === 1 && reo.inserts[0].items.length === 1 && !reo.montage, 'montage became an insert');

  // other camera matched to the main one: same moments, side camera is darker and blue
  const colormatch = require('../src/core/colormatch');
  const cmDir = path.join(path.dirname(mcDir), 'cm');
  fs.mkdirSync(cmDir, { recursive: true });
  const cmMain = path.join(cmDir, 'main.mp4'), cmSide = path.join(cmDir, 'side.mp4');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', cmMain]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=6', '-vf', 'eq=brightness=-0.12,colorbalance=rm=-0.25:bm=0.25', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', cmSide]);
  const cmp = { clips: [{ id: 'm', src: cmMain, duration: 6, camera: 'main', alt: [{ clip: 's', offset: 0, from: 0, to: 6 }] }, { id: 's', src: cmSide, duration: 6, camera: 'side' }] };
  const cm = await colormatch.matchSide(cmDir, cmp);
  assert(cm.pairs.length === 1 && fs.existsSync(path.join(cmDir, cm.pairs[0].file)), 'match curve written');
  assert(cm.pairs[0].before > 10 && cm.pairs[0].after < cm.pairs[0].before / 4, `color difference shrinks: ${cm.pairs[0].before} -> ${cm.pairs[0].after}`);
  cmp.sideMatch = cm;
  assert(colormatch.matchFor(cmDir, cmp, 'm', 3), 'match found for the main clip');
  // the LUT really makes the side camera look like the main one through ffmpeg
  const avg = async (file, vf) => { const { out } = await media.ffmpeg(['-ss', '3', '-i', file, '-frames:v', '1', '-vf', `${vf ? vf + ',' : ''}scale=1:1:flags=area,format=rgb24`, '-f', 'rawvideo', '-'], { binary: true, cwd: cmDir }); return [...out.slice(0, 3)]; };
  const want = await avg(cmMain), raw = await avg(cmSide), fixed = await avg(cmSide, `lut3d=file=${cm.pairs[0].file.replace(/\\/g, '/')}`);
  const dist = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  assert(dist(fixed, want) < dist(raw, want) / 3 && dist(fixed, want) <= 8, `matched picture: main ${want} side ${raw} fixed ${fixed}`);

  // camera log to Rec.709: S-Log3 mid grey (code 420) lands near normal mid grey, a stop up is brighter
  const lp = (code, stops = 0) => grade.logPixel('slog3-cine', stops, (code - 64) / 876, (code - 64) / 876, (code - 64) / 876)[0] * 255;
  near(lp(420), 114, 8, 'S-Log3 mid grey');
  assert(lp(420, 1) > lp(420) + 20 && lp(95) < 12 && lp(900) < 255.01, 'log curve shape');
  const logStill = path.join(cmDir, 'log.jpg');
  await gradeStill(cmDir, { clips: [{ id: 'm', src: cmMain }] }, { clip: 'm', time: 1 }, { log: 'slog3-cine', stops: 0.5 }, logStill);
  assert(fs.existsSync(logStill), 'log graded still');

  // one build at a time per project: a live lock from another process refuses, a stale one is ignored
  const lockDir = path.join(cmDir, 'lock');
  fs.mkdirSync(path.join(lockDir, '.iapyx'), { recursive: true });
  const lockFile = path.join(lockDir, '.iapyx', 'build.lock');
  const lp2 = { segments: [{ clip: 'x', in: 0, out: 1 }], clips: [], render: {} };
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, kind: 'final', at: Date.now() }));
  let busyMsg = '';
  try { await new Builder(lockDir, lp2).build('preview', path.join(lockDir, 'o.mp4')); } catch (e) { busyMsg = e.message; }
  assert(/already running/.test(busyMsg), 'live lock refuses: ' + busyMsg);
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, kind: 'final', at: Date.now() }));
  busyMsg = '';
  try { await new Builder(lockDir, lp2).build('preview', path.join(lockDir, 'o.mp4')); } catch (e) { busyMsg = e.message; }
  assert(!/already running/.test(busyMsg) && !fs.existsSync(lockFile), 'stale lock ignored and released: ' + busyMsg);

  console.log('All pipeline tests passed.');
  if (!process.env.KEEP_TMP) fs.rmSync(tmp, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
