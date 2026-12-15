// End-to-end render test with generated media (no real footage needed).
// Run: npm test
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const settings = require('../src/core/settings');
const media = require('../src/core/media');
const project = require('../src/core/project');
const { render } = require('../src/core/render');

(async () => {
  const tmp = path.join(__dirname, 'tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  const footage = path.join(tmp, 'Footage', '2026-12-14 Test Shoot', 'Cam');
  fs.mkdirSync(footage, { recursive: true });
  settings.init(path.join(tmp, 'appdata'));

  const clip = path.join(footage, 'talk.mp4');
  const vertical = path.join(footage, 'phone.mp4');
  const photo = path.join(footage, 'photo.jpg');
  const song = path.join(tmp, 'song.mp3');
  const vo = path.join(tmp, 'vo.wav');
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=4', '-f', 'lavfi', '-i', 'sine=f=300:d=4', '-shortest', '-c:v', 'libx264', '-c:a', 'aac', clip]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc=s=720x1280:r=30:d=3', '-c:v', 'libx264', vertical]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'mandelbrot=s=800x1000', '-frames:v', '1', photo]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=440:d=20', song]);
  await media.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=f=200:d=2', vo]);
  const sizeBefore = fs.statSync(clip).size;

  const dir = path.join(tmp, 'Project');
  project.create(dir, 'Test Video');
  const { project: p } = project.open(dir);
  p.sources = [path.join(tmp, 'Footage', '2026-12-14 Test Shoot')];
  project.save(dir, p);
  const lib = await project.scan(dir);
  assert.strictEqual(lib.filter(x => x.kind === 'video').length, 2, 'found 2 clips');
  assert.ok(lib.every(x => !x.error), 'no probe errors: ' + JSON.stringify(lib.filter(x => x.error)));

  fs.writeFileSync(path.join(dir, '.iapyx', 'transcripts', lib.find(x => x.name === 'talk.mp4').id + '.json'),
    JSON.stringify({ segments: [{ start: 0.2, end: 1.5, text: 'Hello, this is a test.' }, { start: 1.6, end: 3, text: 'Second line.' }] }));

  p.timeline.video = [
    { id: 'a', type: 'title', text: 'For Dad', sub: '1960 – 2025', duration: 2, fadeIn: 0.5, fadeOut: 0.5, chapter: 'Intro' },
    { id: 'b', type: 'clip', src: clip, in: 0.5, out: 3.5, fit: 'fit', chapter: 'Story' },
    { id: 'c', type: 'image', src: photo, duration: 2, motion: 'zoom-in', fadeIn: 0.3 },
    { id: 'd', type: 'clip', src: vertical, in: 0, out: 2, fit: 'blur' }
  ];
  p.timeline.overlays = [
    { id: 'o1', type: 'lowerthird', text: 'Michael Joseph', sub: 'MJJ Tech', start: 2.2, end: 4.5 },
    { id: 'o2', type: 'text', text: 'It\'s been a year.', position: 'top', start: 5, end: 7 },
    { id: 'o3', type: 'subscribe', start: 7, end: 9 },
    { id: 'o4', type: 'image', src: photo, position: 'top-right', size: 0.2, start: 3, end: 6 }
  ];
  p.timeline.music = [{ id: 'm', src: song, start: 0, volume: 0.3, fadeIn: 1, fadeOut: 2 }];
  p.timeline.voice = [{ id: 'v', src: vo, start: 5 }];
  p.captions = { enabled: true, mode: 'burned' };
  p.fundraiser = { enabled: true, title: 'Support the fundraiser', note: 'In memory of Dad', url: 'https://example.org/campaign/123/donate', showQr: true, placement: 'end', duration: 3 };
  project.save(dir, p);

  for (const profileName of ['Draft preview (540p, fast)', 'Shorts / TikTok / Reels (9:16)']) {
    const t0 = Date.now();
    const { promise } = render(dir, project.open(dir).project, { profileName, onLog: s => console.log('  ' + s) });
    const r = await promise;
    const info = await media.probe(r.file);
    console.log(profileName, '->', path.basename(r.file), info.width + 'x' + info.height, info.duration.toFixed(2) + 's', ((Date.now() - t0) / 1000).toFixed(1) + 's render');
    assert.ok(Math.abs(info.duration - 12) < 0.4, 'duration ~12s, got ' + info.duration);
    assert.ok(info.hasAudio, 'has audio');
    console.log('  chapters:', r.chapters.join(' | '));
  }
  assert.strictEqual(fs.statSync(clip).size, sizeBefore, 'footage untouched');
  console.log('OK');
})().catch(e => { console.error(e); process.exit(1); });
