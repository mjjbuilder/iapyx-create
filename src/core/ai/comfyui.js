// Runs music / image / video jobs on a local ComfyUI server (default
// http://127.0.0.1:8188, or another PC on your network, e.g. the 5090 box).
//
// Workflows: in ComfyUI open Templates, pick the model's template (e.g. "ACE-Step",
// "Flux Schnell", "Wan 2.2 5B"), run it once so ComfyUI downloads the models, then
// Workflow > Export (API) and import that file in Iapyx Create Setup. We patch the
// prompt, seed, duration and size into it automatically. You can also put
// {{prompt}}, {{negative}}, {{lyrics}}, {{seconds}}, {{frames}}, {{width}},
// {{height}}, {{seed}} or {{image}} in any text field to control exactly where they go.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SAMPLERS = /KSampler|SamplerCustom|Sampler/i;

function patch(workflow, p) {
  const wf = JSON.parse(JSON.stringify(workflow));
  const nodes = Object.entries(wf).filter(([, n]) => n && n.inputs);
  const vars = {
    '{{prompt}}': p.prompt || '', '{{negative}}': p.negative || '', '{{lyrics}}': p.lyrics || '[inst]',
    '{{seconds}}': p.seconds, '{{frames}}': p.frames, '{{width}}': p.width, '{{height}}': p.height, '{{seed}}': p.seed, '{{image}}': p.image
  };
  let usedPlaceholder = false;
  for (const [, n] of nodes) {
    for (const [k, v] of Object.entries(n.inputs)) {
      if (typeof v === 'string' && vars[v.trim()] !== undefined && vars[v.trim()] !== null) { n.inputs[k] = vars[v.trim()]; usedPlaceholder = usedPlaceholder || v.includes('prompt'); }
    }
  }

  // Follow a conditioning link upstream to the node that holds the text.
  const textNode = (link, depth = 0) => {
    if (!Array.isArray(link) || depth > 6) return null;
    const n = wf[link[0]];
    if (!n) return null;
    if (typeof n.inputs.text === 'string' || typeof n.inputs.tags === 'string' || typeof n.inputs.prompt === 'string') return n;
    for (const v of Object.values(n.inputs)) { const r = Array.isArray(v) ? textNode(v, depth + 1) : null; if (r) return r; }
    return null;
  };
  const setText = (n, text) => {
    if (!n) return false;
    if (typeof n.inputs.tags === 'string') n.inputs.tags = text;        // ACE-Step
    else if (typeof n.inputs.text === 'string') n.inputs.text = text;
    else if (typeof n.inputs.prompt === 'string') n.inputs.prompt = text;
    if (typeof n.inputs.lyrics === 'string') n.inputs.lyrics = p.lyrics || '[inst]';
    return true;
  };

  if (!usedPlaceholder) {
    let done = false;
    for (const [, n] of nodes.filter(([, n]) => SAMPLERS.test(n.class_type))) {
      if (n.inputs.positive && setText(textNode(n.inputs.positive), p.prompt)) done = true;
      if (n.inputs.negative && p.negative) setText(textNode(n.inputs.negative), p.negative);
      // ACE-Step / Flux guiders route positive through other nodes
      if (!done && n.inputs.guider) done = setText(textNode(n.inputs.guider), p.prompt);
    }
    if (!done) {
      const first = nodes.find(([, n]) => /TextEncode|Prompt/i.test(n.class_type) && (typeof n.inputs.text === 'string' || typeof n.inputs.tags === 'string'));
      if (first) setText(first[1], p.prompt); else throw new Error('Could not find the prompt field in this workflow. Put {{prompt}} in its text box and export it again.');
    }
  }

  for (const [, n] of nodes) {
    const i = n.inputs;
    for (const k of ['seed', 'noise_seed']) if (typeof i[k] === 'number') i[k] = p.seed;
    if (p.seconds && typeof i.seconds === 'number') i.seconds = p.seconds;                 // EmptyAceStepLatentAudio
    if (p.frames && typeof i.length === 'number' && /Latent|Video|Wan|LTX/i.test(n.class_type)) i.length = p.frames;
    if (p.frames && typeof i.num_frames === 'number') i.num_frames = p.frames;
    if (p.aspect && typeof i.width === 'number' && typeof i.height === 'number' && /Latent|Video|Wan|LTX|Image/i.test(n.class_type)) {
      const long = Math.max(i.width, i.height);
      const [w, h] = p.aspect >= 1 ? [long, long / p.aspect] : [long * p.aspect, long];
      i.width = Math.round(w / 16) * 16; i.height = Math.round(h / 16) * 16;
    }
    if (p.image && n.class_type === 'LoadImage') i.image = p.image;
  }
  return wf;
}

class ComfyUI {
  constructor(url) { this.url = (url || 'http://127.0.0.1:8188').replace(/\/$/, ''); this.client = crypto.randomUUID(); }

  async ok() {
    try { const r = await fetch(this.url + '/system_stats', { signal: AbortSignal.timeout(3000) }); return r.ok ? await r.json() : null; } catch { return null; }
  }

  async upload(file) {
    const fd = new FormData();
    fd.append('image', new Blob([fs.readFileSync(file)]), path.basename(file));
    fd.append('overwrite', 'true');
    const r = await fetch(this.url + '/upload/image', { method: 'POST', body: fd });
    if (!r.ok) throw new Error('ComfyUI upload failed: ' + r.status);
    const j = await r.json();
    return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
  }

  // Runs a workflow, waits for it, downloads every output file into outDir.
  async run(workflow, params, outDir, onProgress, isCancelled = () => false) {
    if (params.imageFile) params.image = await this.upload(params.imageFile);
    const prompt = patch(workflow, params);
    const r = await fetch(this.url + '/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt, client_id: this.client }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.prompt_id) throw new Error('ComfyUI rejected the workflow: ' + JSON.stringify(j.error || j.node_errors || j).slice(0, 600));
    const id = j.prompt_id;
    const t0 = Date.now();
    for (;;) {
      if (isCancelled()) { await fetch(this.url + '/interrupt', { method: 'POST' }).catch(() => {}); throw new Error('Cancelled'); }
      await new Promise(res => setTimeout(res, 2000));
      const h = await (await fetch(`${this.url}/history/${id}`)).json().catch(() => ({}));
      const item = h[id];
      if (onProgress) onProgress({ stage: `Generating on ComfyUI (${Math.round((Date.now() - t0) / 1000)}s)` });
      if (!item) continue;
      if (item.status && item.status.status_str === 'error') {
        const msg = (item.status.messages || []).find(m => m[0] === 'execution_error');
        throw new Error('ComfyUI error: ' + (msg ? msg[1].exception_message : 'see the ComfyUI console'));
      }
      const files = [];
      for (const out of Object.values(item.outputs || {})) {
        for (const arr of Object.values(out)) {
          if (!Array.isArray(arr)) continue;
          for (const f of arr) if (f && f.filename && f.type !== 'temp') files.push(f);
        }
      }
      if (!files.length) { if (item.status && item.status.completed) throw new Error('ComfyUI finished but produced no files. Does the workflow end in a Save node?'); continue; }
      fs.mkdirSync(outDir, { recursive: true });
      const saved = [];
      for (const f of files) {
        const q = new URLSearchParams({ filename: f.filename, subfolder: f.subfolder || '', type: f.type || 'output' });
        const data = Buffer.from(await (await fetch(`${this.url}/view?${q}`)).arrayBuffer());
        const dest = uniq(path.join(outDir, `${params.name || 'gen'}_${f.filename}`));
        fs.writeFileSync(dest, data);
        saved.push(dest);
      }
      return saved;
    }
  }
}

function uniq(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 2; ; i++) { const c = path.join(dir, `${name}_${i}${ext}`); if (!fs.existsSync(c)) return c; }
}

module.exports = { ComfyUI, patch, uniq };
