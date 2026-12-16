// Routes each AI task to the backend picked in AI setup: the app's own local runtime
// by default, or an optional cloud service.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const settings = require('../settings');
const { TASKS, recommend, modelInfo } = require('./catalog');
const hardware = require('./hardware');
const runtime = require('../runtime');
const cloud = require('./cloud');
const claude = require('../claude');
const { uniq } = require('../util');

function which(bin, args = ['--version']) {
  return new Promise(resolve => {
    const p = spawn(bin, args, { shell: process.platform === 'win32', windowsHide: true });
    let out = '';
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
    p.on('error', () => resolve(null));
    p.on('close', c => resolve(c === 0 ? out.trim().split('\n')[0] : null));
    setTimeout(() => { try { p.kill(); } catch { /* done */ } resolve(null); }, 15000);
  });
}

let hwCache = null;
async function hw() { if (!hwCache) hwCache = await hardware.detect(); return hwCache; }

// Settings from an older version (Ollama/ComfyUI model names) are replaced by the
// recommendation for this PC.
async function normalized() {
  const s = settings.get();
  const rec = recommend((await hw()).bestVramGb);
  // First run: start from the recommendation for this PC's GPU.
  if (!s.aiAuto) return settings.set({ aiAuto: true, ai: Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, { ...s.ai[k], ...v }])) });
  const fix = {};
  for (const task of Object.keys(TASKS)) {
    const c = s.ai[task] || {};
    const ok = c.backend === 'local' ? TASKS[task].local.some(m => m.id === c.model) : TASKS[task].cloud.some(x => x.id === c.backend);
    if (!ok) fix[task] = { ...c, ...rec[task] };
  }
  return Object.keys(fix).length ? settings.set({ ai: fix }) : s;
}

async function status() {
  const s = await normalized();
  const [h, claudeV] = await Promise.all([hw(), which(s.claudePath || 'claude')]);
  const rt = runtime.status();
  const models = {};
  for (const [task, t] of Object.entries(TASKS)) for (const m of t.local) models[`${task}:${m.id}`] = rt.installed && runtime.hasModel(task, m.id);
  return { hw: h, recommended: recommend(h.bestVramGb), runtime: rt, models, claude: claudeV, tasks: TASKS, ai: s.ai };
}

// ---------- writing ----------
async function write(messages, { onToken, onProgress, dir } = {}) {
  const s = await normalized();
  const cfg = s.ai.write;
  if (cfg.backend === 'claude-code') {
    const prompt = messages.map(m => (m.role === 'system' ? m.content : `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)).join('\n\n');
    const { promise } = claude.ask(dir, prompt, { fresh: true, onEvent: e => e.type === 'text' && onToken && onToken(e.text) });
    return promise;
  }
  const r = await runtime.request('write', { model: cfg.model, gb: modelInfo('write', cfg.model).gb, messages }, ev => { if (ev.token) { if (onToken) onToken(ev.token); } else if (onProgress) onProgress(ev); });
  return r.text;
}

// Warm up at launch: import PyTorch, and load the writing model if it's already downloaded.
async function warmup() {
  const s = await normalized();
  if (!runtime.status().installed) return;
  runtime.warm();
  const cfg = s.ai.write;
  if (cfg.backend === 'local' && runtime.hasModel('write', cfg.model)) runtime.request('preload_write', { model: cfg.model, gb: modelInfo('write', cfg.model).gb }).catch(() => {});
}

// ---------- transcription ----------
async function transcribe(file, outJson, onProgress) {
  const s = await normalized();
  return runtime.request('transcribe', { file, out: outJson, model: s.ai.transcribe.model, gb: modelInfo('transcribe', s.ai.transcribe.model).gb }, ev => onProgress && onProgress(ev));
}

// ---------- download a model ahead of time ----------
async function downloadModel(task, model, onProgress) {
  const info = modelInfo(task, model);
  if (task === 'music' && model.includes('/')) { await runtime.ensureStableAudio(onProgress); return runtime.request('download', { repo: model, gb: info.gb, label: info.name || model }, onProgress); }
  if (task === 'music') return runtime.downloadMusicModel(model, onProgress, info.gb);
  const repo = task === 'transcribe' ? `Systran/faster-whisper-${model}` : model;
  return runtime.request('download', { repo, gb: info.gb, label: info.name || model }, onProgress);
}

// ---------- music via ACE-Step ----------
async function musicEngine(cfg, onProgress) {
  if (!runtime.hasModel('music', cfg.model)) await runtime.downloadMusicModel(cfg.model, onProgress, modelInfo('music', cfg.model).gb);
  // The writing/image model can hold most of the GPU; music needs it, or it crawls.
  if (onProgress) onProgress({ stage: 'Freeing GPU memory for music', pct: null });
  await runtime.unloadWorker();
  return runtime.musicServer(cfg.model, onProgress);
}

// ACE-Step reads WAV most reliably: convert any reference (MP3, M4A, a WebM recording…) first.
async function asWav(file) {
  const media = require('../media');
  const d = path.join(runtime.P.root, 'tmp-music', 'refs'); fs.mkdirSync(d, { recursive: true });
  const out = path.join(d, path.basename(file).replace(/\.[^.]+$/, '') + '_' + fs.statSync(file).size + '.wav');
  if (!fs.existsSync(out)) await media.ffmpeg(['-y', '-i', file, '-vn', '-ac', '2', '-ar', '48000', out]);
  return out;
}

// Send one task to ACE-Step. Audio files go up as multipart uploads (its API only reads
// absolute paths from its temp folder). Resolves with the parsed result list.
async function musicTask(srv, body, files, { label, onProgress, isCancelled, onFail }) {
  const postJson = (u, b) => fetch(srv.url + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
  const release = async () => {
    let r;
    if (files && Object.keys(files).length) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(body)) if (v !== undefined && v !== null) fd.append(k, String(v));
      for (const [k, f] of Object.entries(files)) fd.append(k, new Blob([fs.readFileSync(f)]), path.basename(f));
      r = await fetch(srv.url + '/release_task', { method: 'POST', body: fd }).then(x => x.json());
    } else r = await postJson('/release_task', body);
    if (r.code !== 200 || !r.data || !r.data.task_id) throw new Error('Music engine: ' + (r.error || JSON.stringify(r).slice(0, 300)));
    return r.data.task_id;
  };
  let id = await release();
  const t0 = Date.now();
  let lastText = '', lastChange = Date.now();
  for (;;) {
    if (isCancelled && isCancelled()) throw new Error('Cancelled');
    await new Promise(res => setTimeout(res, 1500));
    const q = await postJson('/query_result', { task_id_list: [id] });
    const item = q.data && q.data[0];
    let pct = null, text = (item && item.progress_text) || '';
    if (item && item.status === 0) { try { const x = [].concat(JSON.parse(item.result || '[]'))[0]; if (x && x.progress) pct = +x.progress; if (x && x.stage && !text) text = x.stage; } catch { /* no progress yet */ } }
    // ACE-Step reports ~0% while it loads checkpoints (about a minute the first time): estimate until real progress shows.
    if (!pct || pct < 0.1) pct = Math.max(pct || 0, Math.min(0.6, (Date.now() - t0) / 100000));
    const key = text + '|' + Math.round(pct * 100);
    if (key !== lastText) { lastText = key; lastChange = Date.now(); }
    if (onProgress) onProgress({ stage: `${label} (${Math.round((Date.now() - t0) / 1000)}s)${text ? ': ' + String(text).trim().slice(0, 80) : ''}`, pct });
    if (Date.now() - lastChange > 10 * 60 * 1000) throw new Error('Music engine made no progress for 10 minutes. Log: <AI folder>/logs/music.log\n' + srv.tail().slice(-800));
    if (!item || item.status === 0) continue;
    if (item.status === 2) {
      if (onFail && onFail()) { id = await release(); continue; }
      throw new Error(`${label} failed: ` + String(item.result || item.error || '').slice(0, 300) + '\n' + srv.tail().slice(-600));
    }
    return [].concat(typeof item.result === 'string' ? JSON.parse(item.result) : item.result);
  }
}

// "Listen" to a song: ACE-Step's own music model describes it (style caption, BPM, key, meter).
async function analyzeMusic(file, { onProgress, isCancelled } = {}) {
  const s = await normalized();
  // Listening always uses ACE-Step's music understanding, whichever model makes the music.
  let cfg = s.ai.music;
  if (cfg.model.includes('/')) cfg = { ...cfg, model: ['acestep-v15-xl-turbo', 'acestep-v15-turbo'].find(m => runtime.hasModel('music', m)) || 'acestep-v15-turbo' };
  const srv = await musicEngine(cfg, onProgress);
  const [res] = await musicTask(srv, { full_analysis_only: true, task_type: 'text2music', lm_backend: 'pt' }, { src_audio: await asWav(file) }, { label: 'Listening', onProgress, isCancelled });
  if (!res) throw new Error('The music engine could not analyze that file.');
  return { prompt: res.prompt || '', bpm: res.bpm || null, keyscale: res.keyscale || '', timesignature: res.timesignature || '', genre: res.genre || '' };
}

// params.reference: { file, mode: 'style' | 'cover', strength 0..1 }
//   style: the track's sound guides a new piece (timbre/feel), melody is new.
//   cover: re-imagines the reference itself (keeps its structure/melody) - NOT royalty-free if the source isn't yours.
async function localMusic(cfg, params, outDir, name, onProgress, isCancelled) {
  const srv = await musicEngine(cfg, onProgress);
  const ref = params.reference && params.reference.file && fs.existsSync(params.reference.file) ? params.reference : null;
  const body = {
    prompt: params.prompt,
    lyrics: params.lyrics && params.lyrics.trim() ? params.lyrics : '[Instrumental]',
    audio_duration: Math.max(10, Math.min(600, +params.seconds || 120)),
    audio_format: 'flac', batch_size: 1, inference_steps: /sft|base/.test(cfg.model) ? 50 : 8, guidance_scale: 7.0,
    thinking: cfg.planner !== false, use_cot_caption: false, use_random_seed: true, lm_backend: 'pt'
  };
  // Tempo and key written in the prompt go into the real fields too; otherwise the song
  // planner fills them in itself (it turned "60 bpm" into 120).
  const bpmInText = (params.prompt || '').match(/(\d{2,3})\s*bpm/i);
  const keyInText = (params.prompt || '').match(/\b([A-G](?:#|b)?\s*(?:major|minor))\b/i);
  const bpm = +params.bpm || (bpmInText && +bpmInText[1]);
  if (bpm) body.bpm = Math.round(bpm);
  if (params.keyscale || keyInText) body.key_scale = params.keyscale || keyInText[1];
  // The planner writes its own rhythmic sketch first; for a beatless piece let the
  // diffusion model follow the description directly.
  if (params.beatless) body.thinking = false;
  if (params.timesignature) body.time_signature = String(params.timesignature);
  const files = {};
  if (ref && ref.mode === 'cover') {
    body.task_type = 'cover';
    body.audio_cover_strength = Math.max(0.05, Math.min(1, +ref.strength || 0.5));
    files.src_audio = await asWav(ref.file);
  } else if (ref) {
    files.reference_audio = await asWav(ref.file);
    body.audio_cover_strength = Math.max(0.05, Math.min(1, +ref.strength || 0.3));
  }
  let retried = false;
  // The song planner (an extra language model) can fail on some setups: retry without it once.
  const onFail = () => { if (retried || !body.thinking || body.task_type === 'cover') return false; retried = true; body.thinking = false; return true; };
  const results = await musicTask(srv, body, files, { label: ref ? (ref.mode === 'cover' ? 'Reworking the reference' : 'Composing from the reference') : 'Composing', onProgress, isCancelled, onFail });
  const out = [];
  fs.mkdirSync(outDir, { recursive: true });
  for (const res of results) {
    if (!res || !res.file) continue;
    const data = Buffer.from(await (await fetch(srv.url + res.file)).arrayBuffer());
    const dest = uniq(path.join(outDir, `${name}.flac`));
    fs.writeFileSync(dest, data);
    out.push(dest);
  }
  if (!out.length) throw new Error('Music engine returned no audio.');
  return out;
}

// Stable Audio 3 runs in the shared worker. The ACE-Step server is stopped first to free the GPU.
async function localMusicSA3(cfg, params, outDir, name, onProgress) {
  runtime.stopMusic();
  await runtime.ensureStableAudio(onProgress);
  const ref = params.reference && params.reference.file && fs.existsSync(params.reference.file) ? params.reference : null;
  const r = await runtime.request('music_sa3', {
    model: cfg.model, gb: modelInfo('music', cfg.model).gb, prompt: params.prompt,
    seconds: Math.max(5, Math.min(380, +params.seconds || 120)),
    init_audio: ref ? await asWav(ref.file) : null, strength: ref ? +ref.strength || 0.5 : null,
    out: path.join(outDir, name + '.wav')
  }, onProgress);
  return r.files;
}

// ---------- generation: music / image / video ----------
// params: { prompt, negative, lyrics, seconds, aspect, imageFile, name }
async function generate(task, params, outDir, { onProgress, isCancelled } = {}) {
  const s = await normalized();
  const cfg = s.ai[task];
  const name = (params.name || task).replace(/[^\w-]+/g, '_').slice(0, 40) + '_' + Date.now().toString(36);
  if (cfg.backend === 'local') {
    const info = modelInfo(task, cfg.model);
    if (task === 'music' && cfg.model.includes('/')) return localMusicSA3(cfg, params, outDir, name, onProgress);
    if (task === 'music') return localMusic(cfg, params, outDir, name, onProgress, isCancelled);
    if (task === 'image') return (await runtime.request('image', { model: cfg.model, gb: info.gb, prompt: params.prompt, aspect: params.aspect, out: path.join(outDir, name + '.png') }, onProgress)).files;
    if (task === 'video') {
      const fps = cfg.fps || info.fps || 24;
      return (await runtime.request('video', {
        model: cfg.model, gb: info.gb, prompt: params.prompt, negative: params.negative, aspect: params.aspect, fps, steps: cfg.steps || 40,
        frames: Math.round((+params.seconds || 5) * fps) + 1, image: params.imageFile, out: path.join(outDir, name + '.mp4')
      }, onProgress)).files;
    }
  }
  if (cfg.backend === 'elevenlabs-music') return cloud.elevenlabsMusic(need(s, 'elevenlabs'), { ...params, model: s.cloudModels.elevenlabsMusic }, outDir, name);
  if (cfg.backend === 'luma') return cloud.lumaVideo(need(s, 'luma'), { ...params, model: s.cloudModels.lumaVideo }, outDir, name, onProgress, isCancelled);
  if (cfg.backend === 'replicate-image') return cloud.replicate(need(s, 'replicate'), s.cloudModels.replicateImage, { prompt: params.prompt, aspect_ratio: aspectName(params.aspect) }, outDir, name, onProgress, isCancelled);
  if (cfg.backend === 'replicate-video') return cloud.replicate(need(s, 'replicate'), s.cloudModels.replicateVideo, { prompt: params.prompt, aspect_ratio: aspectName(params.aspect) }, outDir, name, onProgress, isCancelled);
  throw new Error('Unknown backend ' + cfg.backend);
}

function need(s, k) { if (!s.keys[k]) throw new Error(`Add your ${k} API key in AI setup first.`); return s.keys[k]; }
function aspectName(a) { return !a ? '16:9' : a >= 1.5 ? '16:9' : a <= 0.7 ? '9:16' : '1:1'; }

module.exports = { status, write, warmup, analyzeMusic, transcribe, generate, downloadModel, TASKS, recommend };
