// Claude API (your Anthropic API key, set in the Setup tab). Used for:
//   revise()   turn timestamped review notes into a new edit
//   titles()   title ideas from the script
//   scriptNotes()  honest notes on the script
const Anthropic = require('@anthropic-ai/sdk');
const { KEYS } = require('./grade');
const { locate, segLen } = require('./edit');

const DEFAULT_MODEL = 'claude-opus-5-5';
const MODELS = [
  ['claude-opus-5-5', 'Claude Opus 5.5 (best, default)'],
  ['claude-sonnet-5-5', 'Claude Sonnet 5.5 (faster, cheaper)'],
  ['claude-fable-5-2', 'Claude Fable 5.2 (most capable, slowest, most expensive)']
];

function client(settings) {
  if (!settings.apiKey) throw new Error('Add your Claude API key in Setup first.');
  return new Anthropic({ apiKey: settings.apiKey });
}

// One structured request. Fallbacks: if the model declines, the API retries on a
// fallback model inside the same call, so a review never just stops.
async function ask(settings, { system, prompt, schema, maxTokens = 32000, effort = 'high' }) {
  const c = client(settings);
  const model = settings.model || DEFAULT_MODEL;
  const params = {
    model, max_tokens: maxTokens, system,
    messages: [{ role: 'user', content: prompt }],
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
  if (!schema) return text;
  try { return JSON.parse(text); } catch { throw new Error('Claude sent back something that was not valid JSON.'); }
}

async function test(settings) {
  const t = await ask(settings, { system: 'Reply with exactly: ok', prompt: 'ping', maxTokens: 2000, effort: 'low' });
  return { ok: true, reply: t.trim().slice(0, 40), model: settings.model || DEFAULT_MODEL };
}

const fmt = t => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };

const num = { type: 'number' };
const REVISE_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'notes', 'segments', 'grade', 'musicMix'],
  properties: {
    summary: { type: 'string' },
    notes: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'done', 'reply'],
      properties: { id: { type: 'string' }, done: { type: 'boolean' }, reply: { type: 'string' } } } },
    segments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['clip', 'in', 'out'],
      properties: { clip: { type: 'string' }, in: num, out: num } } },
    grade: { type: 'object', additionalProperties: false, required: KEYS, properties: Object.fromEntries(KEYS.map(k => [k, num])) },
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

You cannot hear the audio or see the picture. You only know the notes, the timing and the clip names. If a note needs something you can't do (new footage, captions, a different song, text on screen), mark it done=false and say briefly why in reply. Replies are one short sentence each, written to the creator. summary is one or two sentences on what changed.`;

async function revise(settings, p, notes, script = '') {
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
Music tracks: ${p.music.map(m => m.name).join(', ') || 'none'}

Notes to address:
${JSON.stringify(noteList, null, 1)}

Return the complete new edit (all segments, not just changed ones), the full grade, the full musicMix, and one entry per note.`;
  return ask(settings, { system: REVISE_SYSTEM, prompt, schema: REVISE_SCHEMA, effort: 'high' });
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

module.exports = { revise, titles, scriptNotes, test, MODELS, DEFAULT_MODEL };
