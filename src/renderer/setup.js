/* AI setup view + small modal helper. Loaded after app.js (shared globals). */

// Electron has no window.prompt, so a tiny modal instead.
function ask(title, placeholder = '', value = '') {
  return new Promise(resolve => {
    const m = document.createElement('div');
    m.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);display:grid;place-items:center;z-index:20';
    m.innerHTML = `<div class="card" style="width:440px"><h3>${esc(title)}</h3><input style="width:100%" placeholder="${esc(placeholder)}" value="${esc(value)}"><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="ghost" data-x>Cancel</button><button data-ok>OK</button></div></div>`;
    document.body.appendChild(m);
    const inp = $('input', m); inp.focus();
    const done = v => { document.body.removeChild(m); resolve(v); };
    $('[data-x]', m).onclick = () => done(null);
    $('[data-ok]', m).onclick = () => done(inp.value.trim() || null);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') done(inp.value.trim() || null); if (e.key === 'Escape') done(null); });
  });
}

VIEWS.setup = async el => {
  el.innerHTML = `<div class="stagehead"><h1>AI setup</h1><p class="muted">Local models first. Cloud is optional.</p></div><div class="card"><p class="muted">Checking your PC…</p></div>`;
  const st = S.status = await call('ai:status');
  S.settings = await call('settings:get');
  const s = S.settings; const hw = st.hw;
  const vram = hw.bestVramGb;
  const T = st.tasks;

  const runtimeCell = task => {
    const t = T[task], cfg = s.ai[task];
    if (cfg.backend !== 'local') {
      const c = t.cloud.find(x => x.id === cfg.backend);
      if (c && c.key) return s.keys[c.key] ? '<span class="pill ok">key set</span>' : '<span class="pill warn">add key below</span>';
      return st.claude ? '<span class="pill ok">Claude Code found</span>' : '<span class="pill warn">Claude Code not found</span>';
    }
    if (t.runtime === 'ollama') {
      if (!st.ollama) return `<span class="pill bad">Ollama not running</span> <a href="#" data-ext="https://ollama.com/download">Get Ollama</a>`;
      const has = st.ollama.some(m => m === cfg.model || m === cfg.model + ':latest');
      return has ? '<span class="pill ok">installed</span>' : `<span class="pill warn">not downloaded</span> <button class="tiny" data-pull="${esc(cfg.model)}">Download ${esc(cfg.model)}</button>`;
    }
    if (t.runtime === 'whisper') {
      return st.whisper ? `<span class="pill ok">faster-whisper ${esc(st.whisper)}</span>` : '<span class="pill warn">not installed</span> <button class="tiny" id="inst-whisper">Install (pip)</button>';
    }
    if (t.runtime === 'comfyui') {
      const m = t.local.find(x => x.id === cfg.model);
      return (st.comfy ? '<span class="pill ok">ComfyUI running</span>' : '<span class="pill bad">ComfyUI not reachable</span> <a href="#" data-ext="https://www.comfy.org/download">Get ComfyUI</a>') +
        ` ${st.workflows[task] ? '<span class="pill ok">workflow imported</span>' : '<span class="pill warn">no workflow</span>'} <button class="ghost tiny" data-wf="${task}">Import workflow…</button>` +
        `<div class="small muted" style="margin-top:4px">In ComfyUI: Templates › <b>${esc(m ? m.template : '')}</b> › run it once (it downloads the model) › Workflow › Export (API) › import that file here.</div>`;
    }
    return '';
  };

  const taskRow = ([task, t]) => {
    const cfg = s.ai[task];
    const note = (t.local.find(m => m.id === cfg.model) || {}).note || '';
    return `<tr><td><b>${esc(t.label)}</b>${t.avoid ? `<div class="small muted">${esc(t.avoid)}</div>` : ''}</td><td>
      <select data-task="${task}" style="width:100%">
        <optgroup label="Local (free, private)">${t.local.map(m => `<option value="local:${m.id}" ${cfg.backend === 'local' && cfg.model === m.id ? 'selected' : ''}>${esc(m.id)}${vram < m.minVram ? ` (needs ${m.minVram} GB)` : st.recommended[task].model === m.id ? ' ★ recommended' : ''}</option>`).join('')}</optgroup>
        ${t.cloud.length ? `<optgroup label="Cloud (optional)">${t.cloud.map(c => `<option value="${c.id}" ${cfg.backend === c.id ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</optgroup>` : ''}
      </select>${cfg.backend === 'local' ? `<div class="small muted" style="margin-top:4px">${esc(note)}</div>` : ''}</td>
      <td>${runtimeCell(task)}</td></tr>`;
  };

  el.innerHTML = `<div class="stagehead"><h1>AI setup</h1><p class="muted">Everything runs on your PC by default. Pick a cloud service per task only if you want to.</p></div>
  <div class="card"><h3>This PC</h3>
    <p>${hw.gpus.length ? hw.gpus.map(g => `<b>${esc(g.name)}</b> · ${g.vramGb} GB VRAM`).join('<br>') : '<span class="warn">No NVIDIA GPU found (or nvidia-smi is missing). Models will be picked for CPU.</span>'}<br><span class="muted small">${hw.ramGb} GB RAM · ${hw.cpus} CPU threads</span></p>
    <button id="use-rec">Use recommended models for this PC</button> <span class="small muted">Picks the best model for each task that fits ${vram} GB of VRAM.</span></div>
  <div class="card"><h3>Models per task</h3><table class="setup"><tr><th style="width:230px">Task</th><th style="width:330px">Model</th><th>Status</th></tr>
    ${Object.entries(T).map(taskRow).join('')}
    <tr><td><b>Assistant: Claude Code</b><div class="small muted">Optional. Uses your Claude subscription, no API key. Can edit the timeline for you.</div></td><td>${st.claude ? `<span class="pill ok">${esc(st.claude)}</span>` : '<span class="pill warn">not found</span> <a href="#" data-ext="https://claude.com/claude-code">Install Claude Code</a>'}</td><td></td></tr>
  </table></div>
  <div class="grid2"><div class="card"><h3>Local servers</h3>
    <label class="block">Ollama URL<input data-s="ollamaUrl" value="${esc(s.ollamaUrl)}"></label><br>
    <label class="block">ComfyUI URL. To render AI video on your other PC, start ComfyUI there with --listen and put its address here, e.g. http://192.168.1.20:8188<input data-s="comfyUrl" value="${esc(s.comfyUrl)}"></label><br>
    <label class="block">Video model frame rate (fps)<input type="number" data-s="ai.video.fps" value="${esc(s.ai.video.fps || 16)}"></label><br>
    <label class="block">Python (for transcription)<input data-s="pythonPath" value="${esc(s.pythonPath)}"></label><br>
    <label class="block">Claude Code command<input data-s="claudePath" value="${esc(s.claudePath)}"></label></div>
  <div class="card"><h3>Folders and cloud keys</h3>
    <label class="block">Footage folders, one per line. Shoots are read from here and never moved.<textarea data-s="footageRoots" rows="3">${esc((s.footageRoots || []).join('\n'))}</textarea></label><br>
    <label class="block">Master SSD folder for finished projects (wrap-up copies here)<input data-s="masterRoot" value="${esc(s.masterRoot || '')}" placeholder="D:\\Michael Video Creation\\YouTube\\mjjtech\\Videos"></label><br>
    <label class="block">Backup folder (wrap-up)<input data-s="backupRoot" value="${esc(s.backupRoot || '')}" placeholder="E:\\_Master Backup"></label><br>
    <h4>Cloud keys (optional)</h4>
    <label class="block">Replicate<input type="password" data-s="keys.replicate" value="${esc(s.keys.replicate)}"></label>
    <label class="block">ElevenLabs<input type="password" data-s="keys.elevenlabs" value="${esc(s.keys.elevenlabs)}"></label>
    <label class="block">Luma<input type="password" data-s="keys.luma" value="${esc(s.keys.luma)}"></label>
    <p class="small muted">Keys are stored only on this PC, in ${esc(s.userData)}.</p></div></div>
  <div class="row"><button id="setup-done">${s.setupDone ? 'Save' : 'Finish setup'}</button><button class="ghost" id="setup-refresh">Re-check</button></div>`;

  $$('[data-task]', el).forEach(sel => { sel.onchange = async () => {
    const [b, m] = sel.value.split(':');
    const task = sel.dataset.task;
    const cur = S.settings.ai[task];
    const next = b === 'local' ? { ...cur, backend: 'local', model: m } : { ...cur, backend: sel.value };
    if (task === 'video' && b === 'local') next.fps = (T.video.local.find(x => x.id === m) || {}).fps || 16;
    S.settings = await call('settings:set', { ai: { [task]: next } });
    VIEWS.setup(el);
  }; });
  $$('[data-s]', el).forEach(inp => inp.addEventListener('change', async () => {
    const keys = inp.dataset.s.split('.'); const patch = {}; let o = patch;
    keys.slice(0, -1).forEach(k => { o = o[k] = {}; });
    o[keys.at(-1)] = inp.dataset.s === 'footageRoots' ? inp.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean) : inp.type === 'number' ? +inp.value : inp.value.trim();
    S.settings = await call('settings:set', patch); toast('Saved');
  }));
  $('#use-rec').onclick = async () => {
    const ai = {};
    for (const [k, v] of Object.entries(st.recommended)) ai[k] = { ...v, ...(k === 'video' ? { fps: (T.video.local.find(x => x.id === v.model) || {}).fps } : {}) };
    S.settings = await call('settings:set', { ai }); toast('Recommended models selected'); VIEWS.setup(el);
  };
  $$('[data-pull]', el).forEach(b => { b.onclick = async () => { b.disabled = true; await runJob('ollama:pull', [b.dataset.pull]); toast('Downloaded ' + b.dataset.pull); VIEWS.setup(el); }; });
  $$('[data-wf]', el).forEach(b => { b.onclick = async () => { const f = await call('ai:importWorkflow', b.dataset.wf); if (f) { toast('Workflow imported'); VIEWS.setup(el); } }; });
  $$('[data-ext]', el).forEach(a => { a.onclick = e => { e.preventDefault(); call('shell:external', a.dataset.ext); }; });
  if ($('#inst-whisper')) $('#inst-whisper').onclick = async () => { await runJob('whisper:install', []); toast('faster-whisper installed'); VIEWS.setup(el); };
  $('#setup-refresh').onclick = () => VIEWS.setup(el);
  $('#setup-done').onclick = async () => { S.settings = await call('settings:set', { setupDone: true }); toast('Setup saved'); go(S.dir ? 'title' : 'home'); };
};
