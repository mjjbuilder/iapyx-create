// Claude API (your Anthropic API key, set in the Setup tab). Used for:
//   revise()   turn timestamped review notes into a new edit
//   titles()   title ideas from the script
//   scriptNotes()  honest notes on the script
//   scoreMusic()   place his songs (and parts of songs) to fit the mood of each moment
//   matchBroll()   pick b-roll from the footage library
const Anthropic = require('@anthropic-ai/sdk');
const { KEYS } = require('./grade');
const { locate, segLen } = require('./edit');

const DEFAULT_MODEL = 'claude-opus-5-5';
const MODELS = [
  ['claude-opus-5-5', 'Claude Opus 5.5 (best, default)'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5 (faster, cheaper)'],
  ['claude-fable-5-2', 'Claude Fable 5.2 (most capable, slowest, most expensive)'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5 (fastest, cheapest)']
];

function client(settings) {
  if (!settings.apiKey) throw new Error('Add your Claude API key in Setup first.');
  return new Anthropic({ apiKey: settings.apiKey });
}

// One structured request. Fallbacks: if the model declines, the API retries on a
// fallback model inside the same call, so a review never just stops.
// content: a string, or content blocks (text + images). cacheSystem marks the system
// prompt for prompt caching (used when a big, unchanging block like the footage
// catalog is sent several times).
async function ask(settings, { system, prompt, content, schema, maxTokens = 32000, effort = 'high', model: modelOverride, cacheSystem, withUsage }) {
  const c = client(settings);
  const model = modelOverride || settings.model || DEFAULT_MODEL;
  const params = {
    model, max_tokens: maxTokens,
    system: cacheSystem ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral', ttl: '1h' } }] : system,
    messages: [{ role: 'user', content: content || prompt }],
    output_config: { effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) }
  };
  let msg;
  try {
    const stream = c.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    msg = await stream.finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new Error('Claude says the API key is not valid. Check it in Setup.');
    if (e instanceof Anthropic.PermissionDeniedError) throw new Error('This API key cannot use that model. Pick another model in Setup.');
    if (e instanceof Anthropic.RateLimitError) throw new Error('Claude is rate limited right now. Try again in a minute.');
    if (e instanceof Anthropic.APIConnectionError) throw new Error('Could not reach Claude. Check your internet connection.');
    if (e instanceof Anthropic.APIError) throw new Error(`Claude API error ${e.status || ''}: ${e.message}`);
    throw e;
  }
  if (msg.stop_reason === 'refusal') throw new Error('Claude declined this request.');
  if (msg.stop_reason === 'max_tokens') throw new Error('Claude ran out of room before finishing. Try fewer notes at a time.');
  // if a fallback model took over, only its answer counts (after the last switch point)
  const lastSwitch = msg.content.map(b => b.type).lastIndexOf('fallback');
  const text = msg.content.slice(lastSwitch + 1).filter(b => b.type === 'text').map(b => b.text).join('');
  let out = text;
  if (schema) { try { out = JSON.parse(text); } catch { throw new Error('Claude sent back something that was not valid JSON.'); } }
  return withUsage ? { data: out, usage: msg.usage, model: msg.model } : out;
}

async function test(settings) {
  const t = await ask(settings, { system: 'Reply with exactly: ok', prompt: 'ping', maxTokens: 2000, effort: 'low' });
  return { ok: true, reply: t.trim().slice(0, 40), model: settings.model || DEFAULT_MODEL };
}

const fmt = t => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };

const num = { type: 'number' };
const BROLL_ITEM = { type: 'object', additionalProperties: false, required: ['at', 'dur', 'id', 'srcIn', 'why'],
  properties: { at: { type: 'number' }, dur: { type: 'number' }, id: { type: 'string' }, srcIn: { type: 'number' }, why: { type: 'string' } } };
const CUE_ITEM = { type: 'object', additionalProperties: false, required: ['track', 'at', 'end', 'trackIn', 'level', 'fadeIn', 'fadeOut', 'why'],
  properties: { track: { type: 'integer' }, at: num, end: num, trackIn: num, level: num, fadeIn: num, fadeOut: num, why: { type: 'string' } } };
const REVISE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'notes', 'segments', 'grade', 'musicMix', 'broll', 'cues'],
  properties: {
    summary: { type: 'string' },
    notes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'done', 'reply'],
      properties: { id: { type: 'string' }, done: { type: 'boolean' }, reply: { type: 'string' } } } },
    segments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['clip', 'in', 'out'],
      properties: { clip: { type: 'string' }, in: num, out: num } } },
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
- grade: the color look for the whole video. Every value runs -100..100 (vignette 0..100), 0 means unchanged. exposure, contrast, saturation (-100 = black and white), warmth (+ warmer/orange, - cooler/blue), tint (+ magenta, - green), shadows, highlights, vignette. Make moderate moves (10 to 25) unless the note asks for a big change.
- musicMix: volume 0..100 (music level under the voice; 18 is a typical bed), duck (lower music while talking), fadeIn/fadeOut seconds, mute: preview-time ranges [{start,end}] where music is silent. Mute times refer to the NEW edit's timeline, so recompute them after you change segments.

- broll: cutaways that cover the talking head while the voice keeps playing. Each is {at: preview second where it starts, dur: seconds (2 to 8), id: a clip id from the footage catalog, srcIn: second inside that clip to start from, why}. Return the full list you want (keep the ones that still fit, with their current at/id/srcIn; drop or replace the ones a note objects to). If there is no catalog, return the current list unchanged. B-roll positions are in NEW edit time, so recompute them if you change segments.
- cues: the music score. Each cue plays song number "track" from trackIn seconds (into the song) over at..end of the video (preview seconds), at level 0-150 percent of musicMix.volume, with fadeIn/fadeOut seconds. Return the full list. If the current score is empty, return [] and use musicMix (the songs then simply play in order). If a note asks for a different song or a different part of a song somewhere, change the cues; song shapes (energy, sections) are listed under Music tracks. Cue times are in NEW edit time.

You cannot hear the audio or see the picture. You only know the notes, the timing, the clip names and the measured song shapes. If a note needs something you can't do (new footage, captions, a song he hasn't added, text on screen), mark it done=false and say briefly why in reply. Replies are one short sentence each, written to the creator. summary is one or two sentences on what changed.`;

async function revise(settings, p, notes, script = '', { lines = [], catalog = [], placements = [], tracks = [], cues = [] } = {}) {
  // test hook: a canned answer instead of a real API call
  if (process.env.IAPYX_FAKE_REVISE) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_REVISE, 'utf8'));
  const clips = p.clips.map(c => ({ id: c.id, name: c.name, duration: +c.duration.toFixed(2) }));
  let acc = 0;
  const segs = p.segments.map((s, i) => {
    const o = { index: i, clip: s.clip, in: s.in, out: s.out, previewStart: +acc.toFixed(2), previewEnd: +(acc + segLen(s)).toFixed(2) };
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
Current b-roll: ${JSON.stringify(placements.map(b => ({ at: b.at, dur: b.dur, id: b.lib, srcIn: b.srcIn, why: b.why })))}

Notes to address:
${JSON.stringify(noteList, null, 1)}

Return the complete new edit (all segments, not just changed ones), the full grade, the full musicMix, the full b-roll and cue lists, and one entry per note.`;
  const system = REVISE_SYSTEM + (catalog.length ? `\n\nFootage catalog (for b-roll), one clip per line: id | date | seconds | description | tags\n${catalogText(catalog)}` : '');
  return ask(settings, { system, prompt, schema: REVISE_SCHEMA, effort: 'high', cacheSystem: catalog.length > 0 });
}

function catalogText(catalog) {
  return catalog.map(c => `${c.id} | ${c.date} | ${c.dur} | ${String(c.desc).replace(/\s+/g, ' ')} | ${(c.tags || []).join(', ')}${c.quality && !/^usable/i.test(c.quality) ? ' | ' + c.quality : ''}`).join('\n');
}

const BROLL_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'broll'],
  properties: { summary: { type: 'string' }, broll: { type: 'array', items: BROLL_ITEM } } };

const BROLL_SYSTEM = `You pick b-roll for a creator's talking-head YouTube video from his personal footage archive. B-roll is a cutaway that covers the talking head for a few seconds while his voice keeps playing.

Pick clips that show what he is talking about at that moment: the places, people, projects and events he mentions. Prefer clips whose date fits the time he is describing. Good b-roll is specific; skip generic matches. Leave the talking head on screen for emotional moments, direct address to the viewer, and the first 10 seconds. Don't cover more than about a third of the video in total. Don't use the same clip twice unless you start from a different part of it. Avoid clips marked shaky, dark, blurry or accidental.

Each pick: at = preview second where it starts (at the start of the words it illustrates), dur = 2 to 8 seconds, id = clip id from the catalog, srcIn = second inside the clip to start from (stay within its length), why = a few words on what it shows and which line it goes with. summary: one or two sentences for the creator.

Footage catalog, one clip per line: id | date | seconds | description | tags | quality problems if any`;

async function matchBroll(settings, p, lines, catalog, { existing = [], ask: extra = '' } = {}) {
  // test hook: a canned answer instead of a real API call
  if (process.env.IAPYX_FAKE_BROLL) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_BROLL, 'utf8'));
  if (!catalog.length) throw new Error('The footage index is empty. Index your footage first.');
  if (!lines.length) throw new Error('No transcript yet.');
  const prompt = `Video: "${p.workingTitle || p.name}".

What he says, with preview times (seconds):
${lines.map(l => `${l.start.toFixed(1)}-${l.end.toFixed(1)}: ${l.text}`).join('\n')}
${existing.length ? `\nB-roll already placed (keep these unless the request says otherwise; add around them): ${JSON.stringify(existing.map(b => ({ at: b.at, dur: b.dur, id: b.lib, why: b.why })))}\n` : ''}${extra ? `\nHis request: ${extra}\n` : ''}
Return the complete b-roll list.`;
  return ask(settings, { system: BROLL_SYSTEM + '\n' + catalogText(catalog), prompt, schema: BROLL_SCHEMA, effort: 'high', cacheSystem: true });
}

const SCORE_SCHEMA = { type: 'object', additionalProperties: false, required: ['summary', 'cues'],
  properties: { summary: { type: 'string' }, cues: { type: 'array', items: CUE_ITEM } } };

const SCORE_SYSTEM = `You score a creator's talking-head YouTube video with his own music files, like a film editor choosing where each song and each part of a song goes.

You can't hear the songs. Each one was measured on his computer: length, tempo, energy over time (0-100), brightness (how much high end, 0-100), and sections labelled intro / quiet / build / peak / drop / steady / outro with their times. Treat energy and sections as the shape of the song: low, dark, slow parts feel reflective or sad; builds feel like rising hope or tension; peaks feel big and triumphant; bright, fast songs feel upbeat. Song names can hint at mood too.

You also get what he says with times, frames from the cut, and the b-roll that covers him. Read the emotional arc of the video: the hook, heavy or vulnerable moments, turning points, the hopeful or resolved ending.

Make cues. Each cue plays one song from trackIn (seconds into that song) for the span at..end of the video (preview seconds). Match the part of the song to the moment: start a song at a quiet section under a heavy story, line a build up with a turning point, let a peak land on the most uplifting line or a b-roll montage, and end the video on a song's real ending (outro) when you can, by choosing trackIn so the song's end meets the video's end. Leave gaps with no music where silence hits harder (a key confession or a pause). Change songs at moments where the mood changes, not mid-sentence. Cues may overlap by a few seconds for a crossfade; give both fades then. Don't loop a short song; use another song or leave a gap. You don't have to use every song.

level is 0-150 percent of his music volume setting: about 100 for normal, 60-80 under quiet heavy talk, 120-150 for music-led moments with no talking. fadeIn/fadeOut are seconds (0-10). The app ducks music under his voice automatically. why: a few words on the pairing, written for him. summary: two or three plain sentences on the overall plan.`;

async function scoreMusic(settings, p, { tracks, lines = [], frames = [], placements = [], total, ask: extra = '' }) {
  // test hook: a canned answer instead of a real API call
  if (process.env.IAPYX_FAKE_SCORE) return JSON.parse(require('fs').readFileSync(process.env.IAPYX_FAKE_SCORE, 'utf8'));
  if (!tracks.length) throw new Error('Add music on the Footage & music page first.');
  const text = `Video: "${p.workingTitle || p.name}", ${fmt(total)} long (${total.toFixed(1)} s).

His songs (use the number as track):
${tracks.map((t, i) => `${i}. ${t.profile}`).join('\n')}

${lines.length ? `What he says, with preview times (seconds):\n${lines.map(l => `${l.start.toFixed(1)}-${l.end.toFixed(1)}: ${l.text}`).join('\n')}` : 'No transcript is available; go by the frames and the title.'}
${placements.length ? `\nB-roll cutaways (he keeps talking under them): ${placements.map(b => `${b.at.toFixed(1)}-${(b.at + b.dur).toFixed(1)}: ${b.desc || b.why}`).join('; ')}\n` : ''}${(p.musicPlan || []).length ? `\nCurrent score (keep what still fits): ${JSON.stringify(cuePlacementsBrief(p, total))}\n` : ''}${extra ? `\nHis request: ${extra}\n` : ''}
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

const TITLES_SCHEMA = { type: 'object', additionalProperties: false, required: ['titles'],
  properties: { titles: { type: 'array', items: { type: 'string' } } } };

async function titles(settings, p, script = '', brief = '') {
  return (await ask(settings, {
    system: 'You write YouTube titles for a creator. Titles are honest to the video, specific, under 60 characters, and make people curious without clickbait. No emojis, no all caps.',
    prompt: `Working title: ${p.workingTitle || p.name}\nBrief: ${brief.trim() || '(none)'}\nScript:\n${script.slice(0, 30000) || '(no script yet)'}\n\nGive 8 title ideas.`,
    schema: TITLES_SCHEMA, maxTokens: 8000, effort: 'medium'
  })).titles;
}

async function scriptNotes(settings, p, script = '') {
  return ask(settings, {
    system: 'You are a straight-talking editor giving notes on a talking-head YouTube script before it is filmed. Be specific and brief: point to lines, say what to cut, what is unclear, and whether the hook earns the first 30 seconds. Plain text, short bullets, no rewrite of the whole script.',
    prompt: `Title: ${p.workingTitle || p.name}\n\nScript:\n${script}`, maxTokens: 16000, effort: 'medium'
  });
}

module.exports = { ask, scoreMusic, matchBroll, revise, titles, scriptNotes, test, MODELS, DEFAULT_MODEL };
