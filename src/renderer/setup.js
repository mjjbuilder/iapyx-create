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
  el.innerHTML = `<div class="stagehead"><h1>AI setup</h1><p class="muted">Checking your PC…</p></div>`;
  const st = S.status = await call('ai:status');
  S.settings = await call('settings:get');
  const s = S.settings; const hw = st.hw; const rt = st.runtime;
  const vram = hw.bestVramGb;
  const T = st.tasks;
  const installing = Object.values(S.jobs).find(j => j.kind === 'install');

  const statusCell = task => {
    const t = T[task], cfg = s.ai[task];
    if (cfg.backend !== 'local') {
      const c = t.cloud.find(x => x.id === cfg.backend);
      if (c && c.key) return s.keys[c.key] ? '<span class="pill ok">key set</span>' : '<span class="pill warn">add key below</span>';
      return st.claude ? '<span class="pill ok">Claude Code found</span>' : '<span class="pill warn">Claude Code not found</span> <a href="#" data-ext="https://claude.com/claude-code">Install</a>';
    }
    const m = t.local.find(x => x.id === cfg.model) || {};
    if (!rt.installed) return `<span class="pill">needs local AI</span> <span class="small muted">~${m.gb} GB model</span>`;
    if (st.models[`${task}:${cfg.model}`]) return '<span class="pill ok">downloaded</span>';
    return `<span class="pill warn">downloads on first use</span> <span class="small muted">~${m.gb} GB</span> <button class="ghost tiny" data-dl="${task}">Download now</button>`;
  };

  const taskRow = ([task, t]) => {
    const cfg = s.ai[task];
    const m = t.local.find(x => x.id === cfg.model) || {};
    const opts = t.local.map(x => {
      const tag = vram < x.minVram ? ` (needs ${x.minVram} GB GPU)` : st.recommended[task].model === x.id ? ' ★' : '';
      return `<option value="local|${x.id}" ${cfg.backend === 'local' && cfg.model === x.id ? 'selected' : ''}>${esc(x.name)}${tag}</option>`;
    }).join('');
    const cloudOpts = t.cloud.length ? `<optgroup label="Cloud (optional)">${t.cloud.map(c => `<option value="${c.id}|" ${cfg.backend === c.id ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</optgroup>` : '';
    return `<tr><td><b>${esc(t.label)}</b></td><td>
      <select data-task="${task}" style="width:100%"><optgroup label="On this PC (free, private)">${opts}</optgroup>${cloudOpts}</select>
      ${cfg.backend === 'local' ? `<div class="small muted" style="margin-top:4px">${esc(m.note || '')}</div>` : ''}</td>
      <td>${statusCell(task)}</td></tr>`;
  };

  const gpuLine = hw.gpus.length
    ? hw.gpus.map(g => `<b>${esc(g.name)}</b> · ${g.vramGb} GB`).join('<br>')
    : '<span class="warn">No NVIDIA GPU found. Writing and captions still work on the CPU; music, images and video need an NVIDIA GPU.</span>';
  const rtLine = rt.installed
    ? `<p><span class="pill ok">installed</span> <span class="small muted">PyTorch ${esc(rt.info.torch || '')} · ${rt.info.cuda ? 'GPU: ' + esc(rt.info.gpu || '') : 'no CUDA GPU visible'}</span></p>`
    : '<p class="muted">One click downloads a private Python with PyTorch and the AI libraries into the app\'s own folder (about 6 GB, once). It doesn\'t install anything else on your PC. Each model then downloads the first time you use it.</p>';
  const rtBtn = rt.installed
    ? '<button class="ghost" id="rt-open">Open models folder</button><span id="rt-legacy"></span>'
    : `<button id="rt-install" ${installing ? 'disabled' : ''}>${installing ? 'Installing…' : 'Install local AI'}</button>`;

  el.innerHTML = `<div class="stagehead"><h1>AI setup</h1><p class="muted">Everything runs on your PC, inside the app. No other programs to install.</p></div>
  <div class="card"><div class="row top"><div style="flex:1"><h3>Local AI</h3>
    <p>${gpuLine}<br><span class="muted small">${hw.ramGb} GB RAM · ${hw.cpus} CPU threads</span></p>${rtLine}</div>
    <div>${rtBtn}</div></div>
    <div class="progress" style="margin-top:10px;${installing ? '' : 'display:none'}" id="rt-prog"><div id="rt-bar"></div></div>
    <div class="small muted" id="rt-stage">${installing ? esc(installing.stage || '') : ''}</div></div>
  <div class="card"><div class="row"><h3 style="margin:0">Model for each job</h3><span style="flex:1"></span><button class="ghost tiny" id="use-rec">Use the best fit for this PC</button></div>
    <table class="setup" style="margin-top:8px"><tr><th style="width:230px">Job</th><th style="width:340px">Model</th><th>Status</th></tr>
    ${Object.entries(T).map(taskRow).join('')}</table>
    ${s.ai.music.backend === 'local' ? `<label style="margin-top:10px"><input type="checkbox" id="m-planner" ${s.ai.music.planner !== false ? 'checked' : ''}> Let ACE-Step plan the song structure first (better songs, a little slower)</label>` : ''}
    <p class="small muted" style="margin-top:10px">Every local model here allows commercial use of what it makes. ACE-Step writes new music each time, and it's yours to use in monetized videos.</p></div>
  <div class="grid2"><div class="card"><h3>Folders</h3>
    <label class="block">Footage folders, one per line. Shoots are read from here and never moved.<textarea data-s="footageRoots" rows="3">${esc((s.footageRoots || []).join('\n'))}</textarea></label><br>
    <label class="block">Master SSD folder for finished projects (wrap-up copies here)<input data-s="masterRoot" value="${esc(s.masterRoot || '')}" data-suggest placeholder="D:\\Michael Video Creation\\YouTube\\mjjtech\\Videos"></label><br>
    <label class="block">Backup folder (wrap-up)<input data-s="backupRoot" value="${esc(s.backupRoot || '')}" data-suggest placeholder="E:\\_Master Backup"></label><br>
    <label class="block">Claude Code command (optional assistant)<input data-s="claudePath" value="${esc(s.claudePath)}"></label></div>
  <div class="card"><h3>Cloud keys (optional)</h3>
    <label class="block">Replicate<input type="password" data-s="keys.replicate" value="${esc(s.keys.replicate)}"></label><br>
    <label class="block">ElevenLabs<input type="password" data-s="keys.elevenlabs" value="${esc(s.keys.elevenlabs)}"></label><br>
    <label class="block">Hugging Face token (only for Stable Audio 3)<input type="password" data-s="keys.huggingface" value="${esc(s.keys.huggingface || '')}" placeholder="hf_…"></label>
    <p class="small muted">Stable Audio 3 is free but gated. Once: sign in to Hugging Face, click Agree on <a href="#" data-ext="https://huggingface.co/stabilityai/stable-audio-3-medium">Stable Audio 3 Medium</a> and on <a href="#" data-ext="https://huggingface.co/google/t5gemma-b-b-ul2">Google T5Gemma</a> (its text encoder), then make a read token at <a href="#" data-ext="https://huggingface.co/settings/tokens">huggingface.co/settings/tokens</a> and paste it here.</p><br>
    <label class="block">Luma<input type="password" data-s="keys.luma" value="${esc(s.keys.luma)}"></label>
    <p class="small muted">Keys are stored only on this PC, in ${esc(s.userData)}.</p></div></div>
  <div class="row"><button id="setup-done">${s.setupDone ? 'Save' : 'Finish setup'}</button><button class="ghost" id="setup-refresh">Re-check</button></div>`;

  $$('[data-task]', el).forEach(sel => { sel.onchange = async () => {
    const [b, m] = sel.value.split('|');
    const task = sel.dataset.task;
    const cur = S.settings.ai[task];
    S.settings = await call('settings:set', { ai: { [task]: b === 'local' ? { ...cur, backend: 'local', model: m } : { ...cur, backend: b } } });
    VIEWS.setup(el);
  }; });
  $$('[data-s]', el).forEach(inp => inp.addEventListener('change', async () => {
    const keys = inp.dataset.s.split('.'); const patch = {}; let o = patch;
    keys.slice(0, -1).forEach(k => { o = o[k] = {}; });
    o[keys.at(-1)] = inp.dataset.s === 'footageRoots' ? inp.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean) : inp.value.trim();
    S.settings = await call('settings:set', patch); toast('Saved');
  }));
  if ($('#m-planner')) $('#m-planner').onchange = async e => { S.settings = await call('settings:set', { ai: { music: { planner: e.target.checked } } }); };
  $('#use-rec').onclick = async () => {
    const ai = {};
    for (const [k, v] of Object.entries(st.recommended)) ai[k] = { ...s.ai[k], ...v };
    S.settings = await call('settings:set', { ai }); toast('Picked the best fit for this PC'); VIEWS.setup(el);
  };
  $$('[data-dl]', el).forEach(b => { b.onclick = async () => {
    b.disabled = true; b.textContent = 'Downloading…';
    const task = b.dataset.dl;
    try { await runJob('ai:download', [task, s.ai[task].model]); toast('Downloaded'); } finally { if (S.stage === 'setup') render(); }
  }; });
  $$('[data-ext]', el).forEach(a => { a.onclick = e => { e.preventDefault(); call('shell:external', a.dataset.ext); }; });
  if ($('#rt-open')) $('#rt-open').onclick = () => call('runtime:open');
  if ($('#rt-legacy')) call('runtime:legacy').then(l => {
    if (l.gb < 0.05 || !$('#rt-legacy')) return;
    $('#rt-legacy').innerHTML = `<button class="ghost" id="rt-legacy-rm" title="${esc(l.dir)}">Remove old duplicate model cache (${l.gb.toFixed(1)} GB)</button>`;
    $('#rt-legacy-rm').onclick = async () => {
      const a = await ask(`Delete the old model cache (${l.gb.toFixed(1)} GB)? It's an unused copy from an earlier version of the app. Your current models, projects and footage are not touched. Type DELETE to confirm.`, 'DELETE');
      if (!/^delete$/i.test((a || '').trim())) return;
      await call('runtime:removeLegacy'); toast('Old model cache removed'); render();
    };
  });
  if ($('#rt-install')) $('#rt-install').onclick = async () => {
    $('#rt-install').disabled = true; $('#rt-install').textContent = 'Installing…'; $('#rt-prog').style.display = '';
    try {
      await runJob('runtime:install', [], { onProgress: j => {
        const bar = $('#rt-bar'), stg = $('#rt-stage');
        if (bar && j.pct != null) bar.style.width = (j.pct * 100) + '%';
        if (stg && j.stage) stg.textContent = j.stage;
      } });
      toast('Local AI installed');
    } finally { if (S.stage === 'setup') render(); }
  };
  $('#setup-refresh').onclick = () => VIEWS.setup(el);
  $('#setup-done').onclick = async () => { S.settings = await call('settings:set', { setupDone: true }); toast('Setup saved'); go(S.dir ? 'title' : 'home'); };
};
