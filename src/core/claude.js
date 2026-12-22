// Claude, through Claude Code on this PC. Every request runs `claude -p` (print mode),
// so it uses the Claude subscription you're signed in to (Max), not API credits.
// Nothing is billed per request; heavy use counts toward your plan's usage limits.
//   revise()       turn timestamped review notes into a new edit
//   scoreMusic()   place your songs (and parts of songs) to fit the mood of each moment
//   matchBroll()   pick b-roll from the footage library
//   titles()       title ideas from the script
//   scriptNotes()  honest notes on the script
// Requests go in on stdin as one stream-json message (text + images), so long prompts
// and video frames never touch the command line. No tools are enabled: Claude only reads
// what it's given and answers in the JSON shape asked for.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { KEYS } = require('./grade');
const { locate, segLen } = require('./edit');

const DEFAULT_MODEL = 'claude-opus-5-5';
const MODELS = [
  ['claude-opus-5-5', 'Claude Opus 5.5 (best, default)'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5 (faster, lighter on usage limits)'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5 (fastest, lightest on usage limits)']
];

// Find the Claude Code program. Native installer: %USERPROFILE%\.local\bin\claude.exe.
// npm install: claude.cmd next to node_modules\@anthropic-ai\claude-code\cli.js (run with node).
function findClaude(settings = {}) {
  if (settings.cliPath) return /\.m?js$/i.test(settings.cliPath) ? { cmd: 'node', pre: [settings.cliPath] } : { cmd: settings.cliPath, pre: [] };
  if (process.platform !== 'win32') return { cmd: 'claude', pre: [] };
  const dirs = [path.join(os.homedir(), '.local', 'bin'), ...String(process.env.PATH || '').split(';').filter(Boolean)];
  for (const d of dirs) {
    const exe = path.join(d, 'claude.exe');
    if (fs.existsSync(exe)) return { cmd: exe, pre: [] };
  }
  for (const d of dirs) {
    if (!fs.existsSync(path.join(d, 'claude.cmd'))) continue;
    const js = path.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    if (fs.existsSync(js)) return { cmd: 'node', pre: [js] };
  }
  return { cmd: 'claude', pre: [] };
}

const LIMIT = /usage limit|limit reached|rate.?limit|out of (extra )?usage|5-hour|weekly limit/i;
const running = new Set();
function cancelAll() { for (const p of running) { try { p.kill(); } catch { /* gone */ } } }

// One structured request. content: a string, or content blocks (text + base64 images).
async function ask(settings, { system, prompt, content, schema, effort = 'high', model: modelOverride, withUsage, timeoutMs = 20 * 60e3 }) {
  if (process.env.IAPYX_FAKE_CLI) return fakeAsk(schema, withUsage);
  const model = modelOverride || settings.model || DEFAULT_MODEL;
  const blocks = typeof (content || prompt) === 'string' ? [{ type: 'text', text: content || prompt }] : [...content];
  // Windows caps a command line at 32,767 characters: long instructions ride along on stdin
  const longSystem = system && system.length > 6000;
  if (longSystem) blocks.unshift({ type: 'text', text: `<instructions>\n${system}\n</instructions>` });
  const sys = longSystem ? 'Follow the instructions at the start of the message.' : (system || 'You are a helpful assistant.');
  const { cmd, pre } = findClaude(settings);
  const args = [...pre, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--tools', '', '--no-session-persistence', '--model', model, '--effort', effort, '--system-prompt', sys];
  if (schema) args.push('--json-schema', JSON.stringify(schema));
  // make sure it signs in with the subscription, never an API key that happens to be set
  const env = { ...process.env };
  // and as a fresh program, even if the app itself was started from inside a Claude session
  for (const k of Object.keys(env)) if (/^ANTHROPIC_|^CLAUDECODE$|^CLAUDE_CODE_|^CLAUDE_AGENT_SDK/.test(k)) delete env[k];
  const cwd = path.join(os.tmpdir(), 'iapyx-claude');
  fs.mkdirSync(cwd, { recursive: true });
  const result = await new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { cwd, env, windowsHide: true });
    running.add(proc);
    let buf = '', err = '', final = null;
    const timer = setTimeout(() => { proc.kill(); reject(new Error('Claude took too long to answer. Try again.')); }, timeoutMs);
    proc.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        try { const j = JSON.parse(line); if (j.type === 'result') final = j; } catch { /* not json */ }
      }
    });
    proc.stderr.on('data', d => { err += d; });
    proc.on('error', e => { clearTimeout(timer); running.delete(proc); reject(new Error(e.code === 'ENOENT'
      ? 'Claude Code is not installed on this PC (or not found). Install it, run "claude" once in a terminal and sign in with your Claude account, then try again.'
      : `Could not start Claude Code: ${e.message}`)); });
    proc.on('close', code => {
      clearTimeout(timer); running.delete(proc);
      if (final) return resolve(final);
      reject(new Error(code === null ? 'Cancelled' : `Claude Code stopped (${code}): ${(err.trim() || 'no answer').slice(-400)}`));
    });
    proc.stdin.on('error', () => { /* closed early; the close handler reports it */ });
    proc.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: blocks } }) + '\n');
  });
  if (result.is_error || result.subtype !== 'success') {
    const why = String(result.result || (result.errors || []).join(' ') || result.subtype || 'unknown error');
    if (LIMIT.test(why)) throw new Error(`You've hit your Claude plan's usage limit for now. ${why.slice(0, 160)}`);
    if (/not (signed|logged) in|login|authenticat|\/login/i.test(why)) throw new Error('Claude Code is not signed in. Open a terminal, run "claude", and sign in with your Claude (Max) account.');
    throw new Error(`Claude: ${why.slice(0, 300)}`);
  }
  let out = result.structured_output !== undefined ? result.structured_output : result.result;
  if (schema && typeof out === 'string') {
    const m = out.match(/\{[\s\S]*\}/);
    try { out = JSON.parse(m ? m[0] : out); } catch { throw new Error('Claude sent back something that was not valid JSON.'); }
  }
  if (!schema && typeof out !== 'string') out = JSON.stringify(out);
  const usedModel = Object.keys(result.modelUsage || {})[0] || model;
  return withUsage ? { data: out, usage: result.usage || {}, model: usedModel } : out;
}

// test hook: a canned answer of the right shape, no Claude call
function fakeAsk(schema, withUsage) {
  const fill = sc => sc.type === 'object' ? Object.fromEntries(Object.entries(sc.properties || {}).map(([k, v]) => [k, fill(v)]))
    : sc.type === 'array' ? [] : sc.type === 'string' ? 'test' : sc.type === 'boolean' ? false : sc.type === 'integer' || sc.type === 'number' ? 0 : null;
  const out = schema ? fill(schema) : 'ok';
  return withUsage ? { data: out, usage: {}, model: 'fake' } : out;
}

async function test(settings) {
  const t = await ask(settings, { system: 'Reply with exactly: ok', prompt: 'ping', effort: 'low' });
  return { ok: true, reply: String(t).trim().slice(0, 40), model: settings.model || DEFAULT_MODEL };
}

const fmt = t => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };

const num = { type: 'number' };
const BROLL_ITEM = { type: 'object', additionalProperties: false, required: ['at', 'dur', 'id', 'srcIn', 'fit', 'why'],
  properties: { at: { type: 'number' }, dur: { type: 'number' }, id: { type: 'string' }, srcIn: { type: 'number' }, fit: { type: 'string', enum: ['fill', 'whole'] }, why: { type: 'string' } } };
const CUE_ITEM = { type: 'object', additionalProperties: false, required: ['track', 'at', 'end', 'trackIn', 'level', 'fadeIn', 'fadeOut', 'why'],
  properties: { track: { type: 'integer' }, at: num, end: num, trackIn: num, level: num, fadeIn: num, fadeOut: num, why: { type: 'string' } } };
const REVISE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'notes', 'segments', 'grade', 'musicMix', 'broll', 'cues'],
  properties: {
    summary: { type: 'string' },
    notes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'done', 'reply'],
      properties: { id: { type: 'string' }, done: { type: 'boolean' }, reply: { type: 'string' } } } },
    segments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['clip', 'in', 'out', 'angle'],
      properties: { clip: { type: 'string' }, in: num, out: num, angle: { type: 'string', enum: ['main', 'side'] } } } },
    grade: { type: 'object', additionalProperties: false, required: KEYS, properties: Object.fromEntries(KEYS.map(k => [k, num])) },
    broll: { type: 'array', items: BROLL_ITEM },
    cues: { type: 'array', items: CUE_ITEM },
    musicMix: { type: 'object', additionalProperties: false, required: ['volume', 'duck', 'fadeIn', 'fadeOut', 'mute'],
      properties: { volume: num, duck: { type: 'boolean' }, fadeIn: num, fadeOut: num,
        mute: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['start', 'end'], properties: { start: num, end: num } } } } }
  }
};

const REVISE_SYSTEM = `You are the editor in a simple talking-head video app. The creator watched a preview of the cut and left notes at timestamps. Your job: change the edit so every note you can act on is addressed, and change nothing else.

The edit is a list of segments played in order. Each segment is a piece of one source clip, from "in" to "out" seconds of that clip's own time. Preview time is the running total of segment lengths. The app already removed long pauses automatically.

What you can change:
- segments: remove, trim, split, reorder, or restore footage. To restore something that was cut, widen a segment's in/out within the clip's duration. Keep cuts on natural pauses: when trimming the start of a sentence, leave about 0.1 s before it.
- angle (per segment): "main" is the front camera; "side" shows the side camera's picture of the same moment (the sound always comes from the main camera). The side angle hides jump cuts: switch angle at a cut between two takes. It's only available where the clip lists side coverage; elsewhere use "main". If a note asks for the other angle somewhere, split segments there as needed.
- grade: the color look for the whole video. Every value runs -100..100 (vignette 0..100), 0 means unchanged. exposure, contrast, saturation (-100 = black and white), warmth (+ warmer/orange, - cooler/blue), tint (+ magenta, - green), shadows, highlights, vignette. Make moderate moves (10 to 25) unless the note asks for a big change.
- musicMix: volume 0..100 (music level under the voice; 18 is a typical bed), duck (lower music while talking), fadeIn/fadeOut seconds, mute: preview-time ranges [{start,end}] where music is silent. Mute times refer to the NEW edit's timeline, so recompute them after you change segments.

- broll: cutaways that cover the talking head while the voice keeps playing (their own sound is never used). Each is {at: preview second where it starts, dur: seconds (2 to 8), id: a clip id from the footage catalog, srcIn: second inside that clip to start from, fit: "fill" (fills the frame, may crop the edges) or "whole" (shows all of it with black bars; use when a note says something important is cut off, or for tall photos of faces), why}. Each b-roll clip keeps its own natural color; the grade only applies to the talking head. Return the full list you want (keep the ones that still fit, with their current at/id/srcIn; drop or replace the ones a note objects to). If there is no catalog, return the current list unchanged. B-roll positions are in NEW edit time, so recompute them if you change segments.
- cues: the music score. Each cue plays song number "track" from trackIn seconds (into the song) over at..end of the video (preview seconds), at level 0-150 percent of musicMix.volume, with fadeIn/fadeOut seconds. Return the full list. If the current score is empty, return [] and use musicMix (the songs then simply play in order). If a note asks for a different song or a different part of a song somewhere, change the cues; song shapes (energy, sections) are listed under Music tracks. Cue times are in NEW edit time.

You cannot hear the audio or see the picture. You only know the notes, the timing, the clip names and the measured song shapes. If a note needs something you can't do (new footage, captions, a song the creator hasn't added, text on screen), mark it done=false and say briefly why in reply. Replies are one short sentence each, written to the creator. summary is one or two sentences on what changed.`;

// The creator edits in layers; notes left on one layer only change that layer.
const LAYER_SCOPE = {
  main: 'These notes are on LAYER 1 (the main cut, the voice and the music). Change only segment in/out times, which segments exist and their order, musicMix and cues. Keep every segment\'s angle as it is (a part you split keeps its angle), and return grade and broll unchanged (b-roll positions recomputed only if timing moved).',
  angles: 'These notes are on LAYER 2 (camera angles). Change only the angle of segments; you may split a segment to switch angle partway. Do not change what is said or the timing, and return grade, musicMix, cues and broll unchanged.',
  footage: 'These notes are on LAYER 3 (extra footage over the talking). Change only broll. Return segments, grade, musicMix and cues unchanged.'
};

async function revise(settings, p, notes, script = '', { lines = [], catalog = [], placements = [], tracks = [], cues = [], layer = null, ending = '' } = {}) {
  // test hook: a canned answer instead of a real API call
  if (process.env.IAPYX_FAKE_REVISE) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_REVISE, 'utf8'));
  const clips = p.clips.filter(c => c.camera !== 'side').map(c => ({ id: c.id, name: c.name, duration: +c.duration.toFixed(2), ...(c.alt ? { sideCoverage: c.alt.map(a => [a.from, a.to]) } : {}) }));
  let acc = 0;
  const segs = p.segments.map((s, i) => {
    const o = { index: i, clip: s.clip, in: s.in, out: s.out, angle: s.angle || 'main', previewStart: +acc.toFixed(2), previewEnd: +(acc + segLen(s)).toFixed(2) };
    acc += segLen(s);
    return o;
  });
  const noteList = notes.map(n => {
    const a = locate(p, n.t), b = n.end != null ? locate(p, n.end) : null;
    return { id: n.id, previewTime: fmt(n.t) + ` (${n.t.toFixed(2)} s)`, ...(n.end != null ? { previewEnd: fmt(n.end) + ` (${n.end.toFixed(2)} s)` } : {}),
      atSegment: a && a.index, atClipTime: a && `${a.clip.name} @ ${a.sourceTime.toFixed(2)} s`,
      ...(b ? { endSegment: b.index, endClipTime: `${b.clip.name} @ ${b.sourceTime.toFixed(2)} s` } : {}), note: n.text };
  });
  const prompt = `Video: "${p.name}", preview length ${fmt(acc)}.
${script.trim() ? `\nThe script it was filmed from (for context only):\n<script>\n${script.slice(0, 30000)}\n</script>\n` : ''}
Source clips:
${JSON.stringify(clips, null, 1)}

Current segments:
${JSON.stringify(segs)}

Current grade: ${JSON.stringify(p.grade)}
Current musicMix: ${JSON.stringify({ volume: p.musicMix.volume, duck: p.musicMix.duck, fadeIn: p.musicMix.fadeIn, fadeOut: p.musicMix.fadeOut, mute: p.musicMix.mute })}
Music tracks (number: shape):
${tracks.length ? tracks.map((t, i) => `${i}. ${t.profile}`).join('\n') : 'none'}
Current score (cues): ${JSON.stringify(cues)}
${lines.length ? `\nWhat is said, with preview times:\n${lines.map(l => `${l.start.toFixed(1)}-${l.end.toFixed(1)}: ${l.text}`).join('\n')}\n` : ''}
Current b-roll: ${JSON.stringify(placements.filter(b => !b.custom).map(b => ({ at: b.at, dur: b.dur, id: b.lib, srcIn: b.srcIn, fit: b.fit || 'fill', why: b.why })))}${placements.some(b => b.custom) ? `\nPinned b-roll the creator added (stays as is; don't put other b-roll over these spans): ${JSON.stringify(placements.filter(b => b.custom).map(b => ({ at: b.at, dur: b.dur, what: b.why })))}` : ''}

Notes to address:
${JSON.stringify(noteList, null, 1)}

Return the complete new edit (all segments, not just changed ones), the full grade, the full musicMix, the full b-roll and cue lists, and one entry per note.${LAYER_SCOPE[layer] ? '\n\n' + LAYER_SCOPE[layer] : ''}${ending ? `\n\nThe ending after the talking (slideshow, cards, their fades and text) is handled separately and is already done in this same revision: ${ending}\nSo for any note part about the ending, treat it as done and don't say it can't be done; address only the rest of the note, and leave the ending out of your summary.` : ''}`;
  const system = REVISE_SYSTEM + (catalog.length ? `\n\nFootage catalog (for b-roll), one clip per line: id | date | seconds | description | tags\n${catalogText(catalog)}` : '');
  return ask(settings, { system, prompt, schema: REVISE_SCHEMA, effort: 'high' });
}

function catalogText(catalog) {
  return catalog.map(c => `${c.id} | ${c.date} | ${c.photo ? 'photo' : c.dur} | ${String(c.desc).replace(/\s+/g, ' ')} | ${(c.tags || []).join(', ')}${c.quality && !/^usable/i.test(c.quality) ? ' | ' + c.quality : ''}`).join('\n');
}

const BROLL_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'broll'],
  properties: { summary: { type: 'string' }, broll: { type: 'array', items: BROLL_ITEM } } };

const BROLL_SYSTEM = `You pick b-roll for a creator's talking-head YouTube video from their personal footage archive. B-roll is a cutaway that covers the talking head for a few seconds while their voice keeps playing.

Pick clips that show what they are talking about at that moment: the places, people, projects and events they mention. Prefer clips whose date fits the time they are describing. Good b-roll is specific; skip generic matches. Leave the talking head on screen for emotional moments, direct address to the viewer, and the first 10 seconds. Don't cover more than about a third of the video in total. Don't use the same clip twice unless you start from a different part of it. Avoid clips marked shaky, dark, blurry or accidental.

Each pick: at = preview second where it starts (at the start of the words it illustrates), dur = 2 to 8 seconds, id = clip id from the catalog, srcIn = second inside the clip to start from (stay within its length), fit = "fill" (fills the frame) or "whole" (all of it with black bars), why = a few words on what it shows and which line it goes with. summary: one or two sentences for the creator.

Footage catalog, one clip per line: id | date | seconds (or photo) | description | tags | quality problems if any. A photo can be used as a still for 2 to 6 seconds (srcIn 0).`;

// Layer 4: transitions and punch-in zooms on parts of the edit.
const TOUCH_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'touches', 'notes'],
  properties: { summary: { type: 'string' },
    touches: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['part', 'tin', 'zoom', 'why'],
      properties: { part: { type: 'integer' }, tin: { type: 'string', enum: ['cut', 'fade', 'dip', 'flash'] }, zoom: { type: 'integer' }, why: { type: 'string' } } } },
    notes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'done', 'reply'],
      properties: { id: { type: 'string' }, done: { type: 'boolean' }, reply: { type: 'string' } } } } } };
const TOUCH_SYSTEM = `You add the finishing touches to a talking-head YouTube video. The edit is a list of parts (numbered from 0). For each part you can set how it comes in (tin) and a punch-in zoom:
- tin: "cut" (normal), "fade" (fades up from black, about 0.5 s: for the very start or a new chapter), "dip" (quick dip through black from the part before: a change of topic or a pause for weight), "flash" (quick white flash: energy, a reveal, a joke landing; use rarely).
- zoom: 0 (none) or 8 to 30 percent punch-in on the talking head. Punch-ins on emphasis, punchlines and important lines keep the eye busy. Alternating 0 and about 12 between consecutive parts also hides jump cuts on one camera. 25 to 30 is a dramatic close-up; use sparingly.
Keep it tasteful: most parts stay "cut" with no zoom. Emotional, quiet moments usually want no effects. Return the full list of touches you want (parts not listed get none), one entry per note (done, and a one-sentence reply to the creator), and a one or two sentence summary.`;
async function touches(settings, p, parts, { notes = [], ask: extra = '' } = {}) {
  if (process.env.IAPYX_FAKE_TOUCHES) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_TOUCHES, 'utf8'));
  const prompt = `Video: "${p.workingTitle || p.name}".

Parts (index, preview start-end seconds, camera, current touches, what is said):
${parts.map(x => `${x.part}. ${x.start.toFixed(1)}-${x.end.toFixed(1)} ${x.angle}${x.fx ? ' ' + JSON.stringify(x.fx) : ''}: ${x.text || '(no words)'}`).join('\n')}
${notes.length ? `\nHis notes on this layer: ${JSON.stringify(notes.map(n => ({ id: n.id, at: fmt(n.t), ...(n.end != null ? { to: fmt(n.end) } : {}), note: n.text })))}\nKeep the touches already there unless a note says otherwise.\n` : ''}${extra ? `\nHis request: ${extra}\n` : ''}`;
  return ask(settings, { system: TOUCH_SYSTEM, prompt, schema: TOUCH_SCHEMA, effort: 'medium' });
}

async function matchBroll(settings, p, lines, catalog, { existing = [], ask: extra = '' } = {}) {
  // test hook: a canned answer instead of a real API call
  if (process.env.IAPYX_FAKE_BROLL) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_BROLL, 'utf8'));
  if (!catalog.length) throw new Error('The footage index is empty. Index your footage first.');
  if (!lines.length) throw new Error('No transcript yet.');
  const prompt = `Video: "${p.workingTitle || p.name}".

What they say, with preview times (seconds):
${lines.map(l => `${l.start.toFixed(1)}-${l.end.toFixed(1)}: ${l.text}`).join('\n')}
${existing.length ? `\nB-roll already placed (keep these unless the request says otherwise; add around them): ${JSON.stringify(existing.filter(b => !b.custom).map(b => ({ at: b.at, dur: b.dur, id: b.lib, fit: b.fit || 'fill', why: b.why })))}\n` : ''}${existing.some(b => b.custom) ? `Pinned (their own, leave these spans alone): ${JSON.stringify(existing.filter(b => b.custom).map(b => ({ at: b.at, dur: b.dur })))}\n` : ''}${extra ? `\nHis request: ${extra}\n` : ''}
Return the complete b-roll list.`;
  return ask(settings, { system: BROLL_SYSTEM + '\n' + catalogText(catalog), prompt, schema: BROLL_SCHEMA, effort: 'high' });
}

const SCORE_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'cues'],
  properties: { summary: { type: 'string' }, cues: { type: 'array', items: CUE_ITEM } } };

const SCORE_SYSTEM = `You score a creator's talking-head YouTube video with their own music files, like a film editor choosing where each song and each part of a song goes.

You can't hear the songs. Each one was measured on their computer: length, tempo, energy over time (0-100), brightness (how much high end, 0-100), and sections labelled intro / quiet / build / peak / drop / steady / outro with their times. Treat energy and sections as the shape of the song: low, dark, slow parts feel reflective or sad; builds feel like rising hope or tension; peaks feel big and triumphant; bright, fast songs feel upbeat. Song names can hint at mood too.

You also get what they say with times, frames from the cut, and the b-roll that covers them. Read the emotional arc of the video: the hook, heavy or vulnerable moments, turning points, the hopeful or resolved ending.

Make cues. Each cue plays one song from trackIn (seconds into that song) for the span at..end of the video (preview seconds). Match the part of the song to the moment: start a song at a quiet section under a heavy story, line a build up with a turning point, let a peak land on the most uplifting line or a b-roll montage, and end the video on a song's real ending (outro) when you can, by choosing trackIn so the song's end meets the video's end. Leave gaps with no music where silence hits harder (a key confession or a pause). Change songs at moments where the mood changes, not mid-sentence. Cues may overlap by a few seconds for a crossfade; give both fades then. Don't loop a short song; use another song or leave a gap. You don't have to use every song.

level is 0-150 percent of their music volume setting: about 100 for normal, 60-80 under quiet heavy talk, 120-150 for music-led moments with no talking. fadeIn/fadeOut are seconds (0-10). The app ducks music under their voice automatically. why: a few words on the pairing, written for them. summary: two or three plain sentences on the overall plan.`;

async function scoreMusic(settings, p, { tracks, lines = [], frames = [], placements = [], total, ask: extra = '' }) {
  // test hook: a canned answer instead of a real API call
  if (process.env.IAPYX_FAKE_SCORE) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_SCORE, 'utf8'));
  if (!tracks.length) throw new Error('Add music on the Footage & music page first.');
  const text = `Video: "${p.workingTitle || p.name}", ${fmt(total)} long (${total.toFixed(1)} s).

His songs (use the number as track):
${tracks.map((t, i) => `${i}. ${t.profile}`).join('\n')}

${lines.length ? `What they say, with preview times (seconds):\n${lines.map(l => `${l.start.toFixed(1)}-${l.end.toFixed(1)}: ${l.text}`).join('\n')}` : 'No transcript is available; go by the frames and the title.'}
${placements.length ? `\nB-roll cutaways (they keep talking under them): ${placements.map(b => `${b.at.toFixed(1)}-${(b.at + b.dur).toFixed(1)}: ${b.desc || b.why}`).join('; ')}\n` : ''}${(p.musicPlan || []).length ? `\nCurrent score (keep what still fits): ${JSON.stringify(cuePlacementsBrief(p, total))}\n` : ''}${extra ? `\nHis request: ${extra}\n` : ''}
${frames.length ? `The images after this are frames from the cut, each labelled with its time.` : ''}
Return the complete list of cues.`;
  const content = [{ type: 'text', text }];
  for (const f of frames) {
    content.push({ type: 'text', text: `Frame at ${f.t.toFixed(1)} s:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: f.data.toString('base64') } });
  }
  return ask(settings, { system: SCORE_SYSTEM, content, schema: SCORE_SCHEMA, effort: 'high' });
}

function cuePlacementsBrief(p, total) {
  const { cuePlacements } = require('./edit');
  return cuePlacements(p, total).map(c => ({ song: c.name, at: c.at, end: c.end, trackIn: c.trackIn, level: c.level, why: c.why }));
}

const TAKES_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'takes'],
  properties: { summary: { type: 'string' }, takes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['clip', 'in', 'out', 'line'],
    properties: { clip: { type: 'string' }, in: num, out: num, line: { type: 'string' } } } } } };

const TAKES_SYSTEM = `You are the editor of a talking-head video, making the first clean cut from raw footage. Speakers rarely get it right in one go: they stumble, stop, restart sentences, repeat lines, say "let me redo that", or chat before and after. Your job: one clean, fluid telling of what they meant to say, built from their best takes, in a natural order.

You get a transcript of every clip, as phrases with times in that clip's own seconds (word-accurate; a phrase ends where they paused), and the script if there was one. Pick takes: each is {clip, in, out, line}, a stretch of one clip to play, in the order they play.

How to pick:
- If there's a script, follow its order and cover it once; paraphrasing is fine. Without a script, follow the order it was filmed in and keep every distinct point once.
- When something was said more than once, use the last complete, fluent take unless an earlier one is clearly better (the last one is usually the keeper).
- Leave out false starts, stumbles, repeated words, restarts, "wait", "let me redo that", "cut", talk to someone off camera, and setup chatter before or after the real content.
- Cut on phrase boundaries: start a take about 0.1 s before its first word and end it about 0.15 s after its last word. Never cut inside a word.
- A take can be one phrase or a whole paragraph if it went cleanly. Keep good ad-libs.
- line: the first few words of what the take says, so the creator can recognise it.
summary: two or three plain sentences for the creator: how many takes you used and anything you had to work around.`;

async function pickTakes(settings, p, script, transcripts, clips) {
  // test hook: a canned answer instead of a real Claude call
  if (process.env.IAPYX_FAKE_TAKES) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_TAKES, 'utf8'));
  const blocks = [];
  for (const c of clips) {
    const ws = (transcripts[c.id] || {}).words || [];
    const phrases = [];
    let cur = null;
    for (const w of ws) {
      if (cur && (w.start - cur.end > 0.3 || cur.text.length > 140)) { phrases.push(cur); cur = null; }
      if (!cur) cur = { start: w.start, end: w.end, text: w.w };
      else { cur.text += ' ' + w.w; cur.end = w.end; }
    }
    if (cur) phrases.push(cur);
    blocks.push(`Clip ${c.id} (${c.name}, ${c.duration.toFixed(1)} s):\n${phrases.map(x => `${x.start.toFixed(2)}-${x.end.toFixed(2)}: ${x.text}`).join('\n') || '(no speech)'}`);
  }
  const prompt = `Video: "${p.workingTitle || p.name}".

${String(script || '').trim() ? `The script:\n<script>\n${String(script).slice(0, 60000)}\n</script>` : 'There is no script for this video.'}

The clips, in the order they were filmed:

${blocks.join('\n\n')}

Return the takes in play order.`;
  return ask(settings, { system: TAKES_SYSTEM, prompt, schema: TAKES_SCHEMA, effort: 'high' });
}

const TITLES_SCHEMA = { type: 'object', additionalProperties: false, required: ['titles'],
  properties: { titles: { type: 'array', items: { type: 'string' } } } };

async function titles(settings, p, script = '', brief = '') {
  return (await ask(settings, {
    system: 'You write YouTube titles for a creator. Titles are honest to the video, specific, under 60 characters, and make people curious without clickbait. No emojis, no all caps.',
    prompt: `Working title: ${p.workingTitle || p.name}\nBrief: ${brief.trim() || '(none)'}\nScript:\n${script.slice(0, 30000) || '(no script yet)'}\n\nGive 8 title ideas.`,
    schema: TITLES_SCHEMA, effort: 'medium'
  })).titles;
}

async function scriptNotes(settings, p, script = '') {
  return ask(settings, {
    system: 'You are a straight-talking editor giving notes on a talking-head YouTube script before it is filmed. Be specific and brief: point to lines, say what to cut, what is unclear, and whether the hook earns the first 30 seconds. Plain text, short bullets, no rewrite of the whole script.',
    prompt: `Title: ${p.workingTitle || p.name}\n\nScript:\n${script}`, effort: 'medium'
  });
}

module.exports = { touches, pickTakes, cancelAll, findClaude, ask, scoreMusic, matchBroll, revise, titles, scriptNotes, test, MODELS, DEFAULT_MODEL };
