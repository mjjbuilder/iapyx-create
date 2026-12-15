// Routes each AI task to the backend picked in Setup (local first, cloud optional).
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const settings = require('../settings');
const { TASKS, recommend } = require('./catalog');
const hardware = require('./hardware');
const { Ollama } = require('./ollama');
const { ComfyUI } = require('./comfyui');
const cloud = require('./cloud');
const claude = require('../claude');

const SCRIPTS = path.join(__dirname, '..', '..', '..', 'scripts').replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);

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

async function status() {
  const s = settings.get();
  const [hw, ollamaModels, comfy, whisper, claudeV] = await Promise.all([
    hardware.detect(),
    new Ollama(s.ollamaUrl).models(),
    new ComfyUI(s.comfyUrl).ok(),
    which(s.pythonPath, ['-c', 'import faster_whisper; print(faster_whisper.__version__)']),
    which(s.claudePath || 'claude')
  ]);
  const workflows = Object.fromEntries(['music', 'image', 'video'].map(t => [t, fs.existsSync(settings.workflowFile(t))]));
  return { hw, recommended: recommend(hw.bestVramGb), ollama: ollamaModels, comfy: comfy ? { ok: true, devices: (comfy.devices || []).map(d => d.name) } : null, whisper, claude: claudeV, workflows, tasks: TASKS, ai: s.ai };
}

// ---- writing ----
// messages: [{role:'system'|'user'|'assistant', content}]
async function write(messages, { onToken, dir, signal } = {}) {
  const s = settings.get();
  const cfg = s.ai.write;
  if (cfg.backend === 'claude-code') {
    const prompt = messages.map(m => (m.role === 'system' ? m.content : `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)).join('\n\n');
    const { promise } = claude.ask(dir, prompt, { fresh: true, onEvent: e => e.type === 'text' && onToken && onToken(e.text) });
    return promise;
  }
  return new Ollama(s.ollamaUrl).chat(cfg.model, messages, onToken, signal);
}

// ---- transcription ----
function transcribe(file, outJson, onProgress) {
  const s = settings.get();
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(outJson), { recursive: true });
    const p = spawn(s.pythonPath, [path.join(SCRIPTS, 'transcribe.py'), file, outJson, s.ai.transcribe.model || 'small'], { windowsHide: true });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; if (onProgress) onProgress({ stage: 'Transcribing ' + path.basename(file) }); });
    p.on('error', e => reject(new Error(`Python not found (${s.pythonPath}). Install Python 3.10+ and run: python -m pip install faster-whisper. ${e.message}`)));
    p.on('close', c => (c === 0 ? resolve(JSON.parse(out.trim().split('\n').pop() || '{}')) : reject(new Error(err.slice(-800) || 'transcription failed'))));
  });
}

// ---- generation: music / image / video ----
// params: { prompt, negative, lyrics, seconds, aspect, imageFile, instrumental, name }
async function generate(task, params, outDir, { onProgress, isCancelled } = {}) {
  const s = settings.get();
  const cfg = s.ai[task];
  const name = (params.name || task).replace(/[^\w\-]+/g, '_').slice(0, 40) + '_' + Date.now().toString(36);
  if (cfg.backend === 'local') {
    const wfFile = settings.workflowFile(task);
    if (!fs.existsSync(wfFile)) throw new Error(`No ComfyUI workflow for ${task} yet. Open Setup and import one (ComfyUI > Templates > ${TASKS[task].local.find(m => m.id === cfg.model)?.template || task} > Export (API)).`);
    const wf = JSON.parse(fs.readFileSync(wfFile, 'utf8'));
    const fps = cfg.fps || TASKS.video.local.find(m => m.id === cfg.model)?.fps || 16;
    const frames = params.seconds ? 4 * Math.round((params.seconds * fps) / 4) + 1 : undefined;
    return new ComfyUI(s.comfyUrl).run(wf, { ...params, name, seed: Math.floor(Math.random() * 2 ** 31), frames: task === 'video' ? frames : undefined }, outDir, onProgress, isCancelled);
  }
  if (cfg.backend === 'elevenlabs-music') return cloud.elevenlabsMusic(need(s, 'elevenlabs'), { ...params, model: s.cloudModels.elevenlabsMusic }, outDir, name);
  if (cfg.backend === 'luma') return cloud.lumaVideo(need(s, 'luma'), { ...params, model: s.cloudModels.lumaVideo }, outDir, name, onProgress, isCancelled);
  if (cfg.backend === 'replicate-image') {
    return cloud.replicate(need(s, 'replicate'), s.cloudModels.replicateImage, { prompt: params.prompt, aspect_ratio: aspectName(params.aspect) }, outDir, name, onProgress, isCancelled);
  }
  if (cfg.backend === 'replicate-video') {
    return cloud.replicate(need(s, 'replicate'), s.cloudModels.replicateVideo, { prompt: params.prompt, aspect_ratio: aspectName(params.aspect) }, outDir, name, onProgress, isCancelled);
  }
  throw new Error('Unknown backend ' + cfg.backend);
}

function need(s, k) { if (!s.keys[k]) throw new Error(`Add your ${k} API key in Setup first.`); return s.keys[k]; }
function aspectName(a) { return !a ? '16:9' : a >= 1.5 ? '16:9' : a <= 0.7 ? '9:16' : '1:1'; }

module.exports = { status, write, transcribe, generate, TASKS, recommend };
