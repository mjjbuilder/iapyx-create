// Your words with their times, per talking-head clip, in that clip's own time.
// Stored in <project>/transcripts/<clip id>.json (not in the cache: a transcript may
// have been paid for). Two sources:
//   elevenlabs  ElevenLabs Scribe speech-to-text (your key), word-accurate
//   estimate    no transcription: the script's words spread over the speaking parts
//               of the edit, in order. Approximate.
const fs = require('fs');
const path = require('path');
const media = require('./media');

const dirOf = dir => path.join(dir, 'transcripts');
const fileOf = (dir, clip) => path.join(dirOf(dir), clip.id + '.json');

function load(dir, p) {
  const out = {};
  for (const c of p.clips) {
    try { const t = JSON.parse(fs.readFileSync(fileOf(dir, c), 'utf8')); if (t.size === c.size) out[c.id] = t; } catch { /* none */ }
  }
  return out;
}

// Script text without Markdown headings or formatting.
function scriptWords(script) {
  return String(script || '').split(/\r?\n/).filter(l => !/^\s*#/.test(l)).join(' ')
    .replace(/[*_>`[\]]/g, ' ').split(/\s+/).filter(Boolean);
}

function estimate(dir, p, script) {
  const words = scriptWords(script);
  if (!words.length) throw new Error('Write the script first: without a transcript, the app estimates timing from it.');
  const segs = p.segments;
  const total = segs.reduce((a, s) => a + (s.out - s.in), 0);
  const per = total / words.length;
  const byClip = {};
  let i = 0, carry = 0;
  for (const s of segs) {
    const L = s.out - s.in;
    const n = Math.round((L + carry) / per);
    carry += L - n * per;
    const list = byClip[s.clip] = byClip[s.clip] || [];
    for (let k = 0; k < n && i < words.length; k++, i++) {
      const st = s.in + (k / n) * L, en = s.in + ((k + 1) / n) * L;
      list.push({ w: words[i], start: +st.toFixed(2), end: +en.toFixed(2) });
    }
  }
  fs.mkdirSync(dirOf(dir), { recursive: true });
  for (const c of p.clips) {
    fs.writeFileSync(fileOf(dir, c), JSON.stringify({ source: 'estimate', size: c.size, words: byClip[c.id] || [] }));
  }
  return load(dir, p);
}

async function elevenlabs(dir, p, key, { onProgress = () => {}, isCancelled = () => false } = {}) {
  if (!key) throw new Error('Add your ElevenLabs API key in Setup first.');
  fs.mkdirSync(dirOf(dir), { recursive: true });
  const have = load(dir, p);
  const todo = p.clips.filter(c => c.hasAudio && c.camera !== 'side' && !(have[c.id] && have[c.id].source === 'elevenlabs'));
  let n = 0;
  for (const c of todo) {
    if (isCancelled()) throw new Error('Cancelled');
    onProgress({ stage: `Transcribing ${path.basename(c.src)} (${++n}/${todo.length})`, pct: (n - 1) / todo.length });
    // send a small mono audio file, not the video
    const tmp = path.join(dir, '.iapyx', 'stt-' + c.id + '.m4a');
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    await media.ffmpeg(['-y', '-i', c.src, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '48k', tmp]);
    const form = new FormData();
    form.append('model_id', 'scribe_v2');
    form.append('timestamps_granularity', 'word');
    form.append('tag_audio_events', 'false');
    form.append('file', new Blob([fs.readFileSync(tmp)], { type: 'audio/mp4' }), path.basename(tmp));
    let res;
    try { res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', headers: { 'xi-api-key': key }, body: form }); }
    catch (e) { throw new Error('Could not reach ElevenLabs: ' + e.message); }
    finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
    if (res.status === 401) throw new Error('ElevenLabs says the API key is not valid. Check it in Setup.');
    if (!res.ok) throw new Error(`ElevenLabs error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = await res.json();
    const words = (j.words || []).filter(w => w.type === 'word').map(w => ({ w: w.text, start: +(+w.start).toFixed(2), end: +(+w.end).toFixed(2) }));
    fs.writeFileSync(fileOf(dir, c), JSON.stringify({ source: 'elevenlabs', size: c.size, text: j.text, words }));
  }
  return load(dir, p);
}

// The edit's speech as lines with preview times, for Claude: one line per ~sentence.
function linesForEdit(p, transcripts) {
  const lines = [];
  let acc = 0;
  for (const s of p.segments) {
    const t = transcripts[s.clip];
    const ws = t ? t.words.filter(w => w.end > s.in && w.start < s.out) : [];
    let cur = null;
    for (const w of ws) {
      const at = acc + Math.max(0, w.start - s.in);
      if (!cur) cur = { start: at, clip: s.clip, srcStart: w.start, text: '' };
      cur.text += (cur.text ? ' ' : '') + w.w;
      cur.end = acc + Math.min(s.out, w.end) - s.in;
      cur.srcEnd = w.end;
      if (/[.!?]["')\]]?$/.test(w.w) || cur.text.length > 160) { lines.push(cur); cur = null; }
    }
    if (cur) lines.push(cur);
    acc += s.out - s.in;
  }
  return lines.map(l => ({ ...l, start: +l.start.toFixed(2), end: +l.end.toFixed(2) }));
}

module.exports = { load, estimate, elevenlabs, linesForEdit, scriptWords };
