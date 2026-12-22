/* Iapyx Create UI. Plain JS, no build step. State lives in S; project.json and the
   .md files on disk are the source of truth. */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const cleanErr = e => String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const call = (ch, ...a) => api.invoke(ch, ...a).catch(e => { toast(cleanErr(e), true); throw e; });
const uid = () => Math.random().toString(36).slice(2, 10);
const fmt = t => { t = Math.max(0, +t || 0); const m = Math.floor(t / 60), s = (t % 60); return `${m}:${s.toFixed(1).padStart(4, '0')}`; };
const clock = t => { t = Math.round(+t || 0); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const base = p => String(p || '').split(/[\\/]/).pop();
const sep = () => (api.platform === 'win32' ? '\\' : '/');
const rel = p => (S.dir && p && p.toLowerCase().startsWith(S.dir.toLowerCase()) ? p.slice(S.dir.length + 1) : p);
const abs = p => (!p ? p : /^([a-zA-Z]:[\\/]|\/)/.test(p) ? p : S.dir + sep() + p);
const segLen = s => Math.max(0, s.out - s.in);
const editLength = p => (p.segments || []).reduce((a, s) => a + segLen(s), 0);
const gb = n => (n > 1e9 ? (n / 1e9).toFixed(1) + ' GB' : (n / 1e6).toFixed(0) + ' MB');

const S = { dir: null, project: null, docs: {}, settings: null, stage: 'home', jobs: {}, busy: {} };

const STAGES = [
  ['title', 'Title & thumbnail'], ['script', 'Script'], ['footage', 'Footage & music'], ['color', 'Color'],
  ['l1', 'Layer 1: Main'], ['l2', 'Layer 2: Angles'], ['l3', 'Layer 3: Footage'], ['l4', 'Layer 4: Touches'],
  ['review', 'Final review'], ['render', 'Render'], ['archive', 'Archive']
];

function toast(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = bad ? 'bad' : ''; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.style.display = 'none'; }, bad ? 8000 : 3500);
}

// ---------- saving: only the fields the UI changed ----------
const dirty = new Set();
let saveT = null;
function saveProject(...keys) {
  keys.forEach(k => dirty.add(k));
  clearTimeout(saveT);
  saveT = setTimeout(flushSave, 350);
}
async function flushSave() {
  clearTimeout(saveT);
  if (!S.dir || !dirty.size) return;
  const patch = {}; for (const k of dirty) patch[k] = S.project[k];
  dirty.clear();
  await call('project:patch', S.dir, patch);
}
const docT = {};
function saveDoc(name, text) {
  S.docs[name] = text; clearTimeout(docT[name]);
  docT[name] = setTimeout(() => call('project:saveText', S.dir, name, text), 500);
}
// A job or the main process changed project.json: take its copy, keep unsaved UI edits.
function adopt(p) {
  if (!p) return;
  const keep = {}; for (const k of dirty) keep[k] = S.project[k];
  S.project = { ...p, ...keep };
}

// ---------- jobs ----------
const jobWaiters = {};
const endedJobs = new Set();
api.onJob(d => {
  if (endedJobs.has(d.id)) return;  // a late message from a job that already ended
  if (d.done) endedJobs.add(d.id);
  const j = S.jobs[d.id] = { ...(S.jobs[d.id] || {}), ...d };
  const w = jobWaiters[d.id];
  if (!d.done && w && w.onProgress) w.onProgress(j);
  if (d.done) {
    delete jobWaiters[d.id]; delete S.jobs[d.id];
    if (w) d.error ? w.reject(new Error(d.error)) : w.resolve(d.result);
  }
  renderJobs();
});
async function runJob(ch, args, hooks = {}) {
  await flushSave();
  const id = await call(ch, ...args);
  return new Promise((resolve, reject) => { jobWaiters[id] = { resolve, reject, ...hooks }; })
    .catch(e => { if (!/Cancelled/.test(e.message)) toast(e.message, true); throw e; });
}
function renderJobs() {
  const list = Object.values(S.jobs).filter(j => !j.done);
  $('#jobs').innerHTML = list.map(j => `<span class="job" title="${esc(j.stage || j.name || j.kind)}"><span class="spin"></span>${esc(j.name || j.kind)}${j.pct ? ' ' + Math.round(j.pct * 100) + '%' : ''} <a href="#" data-cancel="${j.id}" title="Stop this">Stop</a></span>`).join('');
  for (const j of list) { const bar = $(`[data-bar="${j.kind}"]`); if (bar) { bar.style.width = Math.round((j.pct || 0) * 100) + '%'; const l = $(`[data-barlabel="${j.kind}"]`); if (l) l.textContent = j.stage || ''; } }
}
document.addEventListener('click', e => { const c = e.target.closest('[data-cancel]'); if (c) { e.preventDefault(); api.invoke('job:cancel', c.dataset.cancel); } });
const busyKind = kind => Object.values(S.jobs).some(j => j.kind === kind && !j.done);
const progressBar = kind => `<div class="progress" style="margin-top:10px"><div data-bar="${kind}"></div></div><div class="small muted" data-barlabel="${kind}" style="margin-top:4px"></div>`;

// ---------- layout ----------
function renderNav() {
  const nav = $('#stages');
  const tab = (k, icon, label) => `<button data-stage="${k}" class="${S.stage === k ? 'on' : ''}"><span class="n">${icon}</span>${label}</button>`;
  let h = tab('home', '◆', 'Projects') + tab('library', '▦', 'Footage library') + tab('setup', '⚙', 'Setup');
  if (S.dir) {
    h += `<div class="sep"></div><div class="small muted" style="padding:4px 10px 6px;font-family:var(--head)">${esc(S.project.name)}</div>`;
    h += STAGES.map(([k, l], i) => tab(k, i + 1, l)).join('');
  }
  nav.innerHTML = h;
}
$('#stages').addEventListener('click', e => { const b = e.target.closest('[data-stage]'); if (b) go(b.dataset.stage); });

function go(stage) { flushSave(); S.stage = stage; $('#main').scrollTop = 0; render(); }

function render() {
  renderNav();
  $('#projname').textContent = S.project && S.dir ? S.project.name : '';
  const fn = (['home', 'setup', 'library'].includes(S.stage) || S.dir) ? (VIEWS[S.stage] || VIEWS.home) : VIEWS.home;
  // A slow view that finishes late writes into a detached node, not over the page you're on.
  const n = S.renderN = (S.renderN || 0) + 1;
  const box = document.createElement('div');
  const main = $('#main'); const keep = main.scrollTop;
  main.replaceChildren(box); main.scrollTop = keep;
  Promise.resolve().then(() => fn(box)).catch(e => { if (n === S.renderN) { console.error(e); toast(cleanErr(e), true); } });
}
const head = (title, sub) => `<div class="stagehead"><h1>${esc(title)}</h1><p class="muted">${sub}</p></div>`;
const nextBtn = (stage, label) => `<div class="row" style="justify-content:flex-end;margin-top:6px"><button class="ghost" data-go="${stage}">${label} →</button></div>`;
document.addEventListener('click', e => { const g = e.target.closest('[data-go]'); if (g) go(g.dataset.go); });

// Inputs bound to project fields: data-p="musicMix.volume"
function bind(el, after) {
  $$('[data-p]', el).forEach(inp => {
    const keys = inp.dataset.p.split('.');
    const v = keys.reduce((o, k) => (o == null ? o : o[k]), S.project);
    if (inp.type === 'checkbox') inp.checked = !!v; else inp.value = v ?? '';
    inp.addEventListener(inp.tagName === 'SELECT' || inp.type === 'checkbox' ? 'change' : 'input', () => {
      let o = S.project; for (const k of keys.slice(0, -1)) o = o[k] = o[k] || {};
      o[keys.at(-1)] = inp.type === 'checkbox' ? inp.checked : (inp.type === 'number' || inp.type === 'range') ? +inp.value : inp.value;
      saveProject(keys[0]); if (after) after(inp);
    });
  });
}
const docEditor = (name, rows = 18) => `<textarea class="doc" data-doc="${name}" rows="${rows}" spellcheck="true">${esc(S.docs[name] || '')}</textarea>`;
function bindDocs(el, after) { $$('[data-doc]', el).forEach(t => t.addEventListener('input', () => { saveDoc(t.dataset.doc, t.value); if (after) after(); })); }

// Small modal prompt (window.prompt doesn't exist in Electron).
function ask(title, placeholder = '', value = '') {
  return new Promise(res => {
    const d = document.createElement('div');
    d.className = 'modal';
    d.innerHTML = `<div class="card" style="width:420px"><h3>${esc(title)}</h3><input style="width:100%" placeholder="${esc(placeholder)}" value="${esc(value)}"><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="ghost" data-x>Cancel</button><button data-ok>OK</button></div></div>`;
    document.body.appendChild(d);
    const inp = $('input', d); inp.focus();
    const done = v => { d.remove(); res(v); };
    $('[data-x]', d).onclick = () => done(null);
    $('[data-ok]', d).onclick = () => done(inp.value.trim() || null);
    inp.onkeydown = e => { if (e.key === 'Enter') done(inp.value.trim() || null); if (e.key === 'Escape') done(null); };
  });
}
function confirmBox(title, body, okLabel = 'OK') {
  return new Promise(res => {
    const d = document.createElement('div');
    d.className = 'modal';
    d.innerHTML = `<div class="card" style="width:460px"><h3>${esc(title)}</h3><p class="muted">${body}</p><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="ghost" data-x>Cancel</button><button data-ok>${esc(okLabel)}</button></div></div>`;
    document.body.appendChild(d);
    $('[data-x]', d).onclick = () => { d.remove(); res(false); };
    $('[data-ok]', d).onclick = () => { d.remove(); res(true); };
  });
}

// ---------- projects ----------
async function newProject() {
  const name = await ask('Name this video', 'e.g. My First Video'); if (!name) return;
  const parent = await call('dialog:folder', 'Where should the project folder go? (your SSD videos folder)', S.settings.projectsRoot || undefined); if (!parent) return;
  await call('settings:set', { projectsRoot: parent }); S.settings.projectsRoot = parent;
  const dir = parent.replace(/[\\/]$/, '') + sep() + name.replace(/[<>:"/\\|?*]+/g, '').trim();
  const r = await call('project:create', dir, name);
  Object.assign(S, { dir, project: r.project, docs: r.docs, stage: 'title' });
  render();
}
async function openProject(dir) {
  await flushSave();
  const r = await call('project:open', dir);
  const same = S.dir === dir && S.stage !== 'home';
  Object.assign(S, { dir, project: r.project, docs: r.docs, stage: same ? S.stage : 'title' });
  render();
}
async function reloadProject() { const r = await call('project:open', S.dir); adopt(r.project); S.docs = r.docs; }

const VIEWS = {};

VIEWS.home = async el => {
  const recents = await call('project:recents');
  el.innerHTML = `<div class="home">
    <div class="hero"><h1>Say it on camera. <span class="grad-text">We'll put it together.</span></h1>
    <p class="muted">Write the title and script, film your talking head, drop the footage folder and your music in. Iapyx Create cuts the pauses, adds the music, grades the color, and lets you revise from notes with Claude. Then render and archive. Your footage is never moved or deleted.</p>
    <div class="row"><button id="h-new">+ New video</button><button class="ghost" id="h-open">Open project folder</button></div></div>
    ${!S.settings.claude.ready ? `<div class="card"><h3>Connect Claude</h3><p class="muted">Claude runs through Claude Code on this PC, using your Claude subscription. Install Claude Code and sign in once to use Revise from notes, b-roll, music matching, title ideas and script notes. Everything else works without it.</p><button data-go="setup">Open Setup</button></div>` : ''}
    <div class="card"><h3>Recent projects</h3><div class="list">${recents.length ? recents.map(r => `<div class="item"><span class="grow">${esc(base(r))}<div class="small muted">${esc(r)}</div></span><button class="ghost tiny" data-open="${esc(r)}">Open</button></div>`).join('') : '<p class="muted">None yet.</p>'}</div></div></div>`;
  $('#h-new', el).onclick = newProject;
  $('#h-open', el).onclick = async () => { const d = await call('dialog:folder', 'Open a project folder'); if (d) openProject(d); };
  $$('[data-open]', el).forEach(b => { b.onclick = () => openProject(b.dataset.open); });
};

// ---------- setup ----------
VIEWS.setup = async el => {
  const s = S.settings = await call('settings:get');
  const models = await call('claude:models');
  el.innerHTML = head('Setup', 'Claude, and where your drives are.') + `
  <div class="card"><h3>Claude</h3>
    <p class="small muted">Claude reads your review notes and changes the edit, matches music and b-roll, suggests titles, and gives script notes. It runs through Claude Code on this PC and uses your Claude subscription (Max), not API credits. Big jobs count toward your plan's usage limits.</p>
    <p class="small" id="s-keynote">${s.claude.ready ? '<span class="ok">Claude Code found on this PC.</span> Press Test to check it\'s signed in.' : '<span class="warn">Claude Code wasn\'t found.</span> Install it from <a href="#" data-ext="https://claude.com/claude-code">claude.com/claude-code</a>, open a terminal, run <b>claude</b> and sign in with your Claude account, then restart this app.'}</p>
    <div class="row" style="margin-bottom:10px"><button class="ghost" id="s-test" ${s.claude.ready ? '' : 'disabled'}>Test</button></div>
    <div class="grid2"><label class="block">Model for editing, titles and notes<select id="s-model">${models.map(([id, l]) => `<option value="${id}" ${s.claude.model === id ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
    <label class="block">Model for describing your footage library<select id="s-imodel">${models.map(([id, l]) => `<option value="${id}" ${s.claude.indexModel === id ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label></div>
  </div>
  <div class="card"><h3>ElevenLabs (transcription)</h3>
    <p class="small muted">Turns what you say into words with exact times, so b-roll lands on the right sentence. About $0.20 per hour of audio on your ElevenLabs account. Each clip is transcribed once and saved in the project. Get a key at <a href="#" data-ext="https://elevenlabs.io/app/settings/api-keys">elevenlabs.io</a> (Settings, API keys).</p>
    <div class="row"><input id="s-elkey" type="password" style="flex:1;min-width:320px" placeholder="${s.elevenlabs.hasKey ? 'Saved. Paste a new key to replace it.' : 'ElevenLabs API key'}"><button id="s-saveel">Save key</button></div>
    <p class="small">${s.elevenlabs.hasKey ? '<span class="ok">Key saved on this PC.</span>' : '<span class="muted">No key yet.</span>'}</p></div>
  <div class="card"><h3>Drives</h3>
    <p class="small muted">Where your videos live and where Archive copies them. Archive copies footage to the footage folder on the archive drive (the one listed below that's on it) and the project to <b>&lt;archive&gt;\\_Master Backup</b>, keeping the same folder names.</p>
    <div class="grid2">
      <label class="block">Master drive (projects live here)<input data-s="masterRoot" value="${esc(s.masterRoot)}" placeholder="D:\\"></label>
      <label class="block">Archive drive<input data-s="archiveRoot" value="${esc(s.archiveRoot)}" placeholder="E:\\"></label>
      <label class="block">Footage folders, one per line<textarea data-s="footageRoots" rows="3">${esc((s.footageRoots || []).join('\n'))}</textarea></label>
      <label class="block">New projects go in<input data-s="projectsRoot" value="${esc(s.projectsRoot)}" placeholder="D:\\Video Creation\\YouTube\\my-channel\\Videos"></label>
    </div></div>
  <p class="small muted">Settings file: ${esc(s.userData)}</p>`;
  $$('[data-ext]', el).forEach(a => { a.onclick = e => { e.preventDefault(); call('shell:external', a.dataset.ext); }; });
  $('#s-test', el).onclick = async () => {
    $('#s-keynote', el).innerHTML = '<span class="muted">Asking Claude…</span>';
    try { const r = await api.invoke('claude:test'); $('#s-keynote', el).innerHTML = `<span class="ok">Works. Claude Code is signed in and answered.</span>`; }
    catch (e) { $('#s-keynote', el).innerHTML = `<span class="bad">${esc(cleanErr(e))}</span>`; }
  };
  $('#s-model', el).onchange = e => call('settings:set', { claude: { model: e.target.value } });
  $('#s-imodel', el).onchange = e => call('settings:set', { claude: { indexModel: e.target.value } });
  $('#s-saveel', el).onclick = async () => {
    const k = $('#s-elkey', el).value.trim(); if (k.length < 20) return toast('Paste the whole ElevenLabs key.', true);
    await call('settings:set', { elevenlabs: { apiKey: k } }); toast('Key saved'); render();
  };
  $$('[data-s]', el).forEach(i => i.addEventListener('change', () => {
    const v = i.dataset.s === 'footageRoots' ? i.value.split(/\r?\n/).map(x => x.trim()).filter(Boolean) : i.value.trim();
    call('settings:set', { [i.dataset.s]: v }); S.settings[i.dataset.s] = v;
  }));
};

// ---------- footage library (b-roll index, shared by all projects) ----------
VIEWS.library = async el => {
  const st = await call('library:status');
  const busy = busyKind('libscan') || busyKind('describe');
  const all = await api.invoke('library:clips').catch(() => []);
  el.innerHTML = head('Footage library', 'Your videos and photos, described by Claude, so the app can find b-roll that matches what you say.') + `
  <div class="cols"><div>
    <div class="card"><h3>Search</h3><input id="l-q" style="width:100%" placeholder="Search descriptions, e.g. drone, dinner, hospital, garage" value="${esc(S.libQ || '')}">
      <div class="thumbs" id="l-grid" style="margin-top:12px"></div><p class="small muted" id="l-more"></p></div>
  </div><div>
    <div class="card"><h3>Index</h3>
      <p class="small muted">Looks in: ${(st.roots || []).map(esc).join(', ') || 'no footage folders set (Setup)'}. A clip on both drives is listed once.</p>
      <p>${st.total} videos and photos found · <b>${st.described}</b> described · ${st.todo} to go${st.failed ? ` · <span class="warn">${st.failed} couldn't be read</span>` : ''}</p>
      <div class="row"><button class="ghost" id="l-scan" ${busy ? 'disabled' : ''}>Look for new footage</button></div>
      <hr>
      <p class="small muted">Claude looks at 4 small frames of each clip (or the photo itself), ${st.batch} per request, 2 requests at a time, through your Claude subscription. Newest footage first. It saves as it goes, so you can stop any time and search what's done.</p>
      <div class="row" style="align-items:center;gap:8px;flex-wrap:wrap">
        <span>Describe</span><input id="l-count" type="number" min="1" max="${st.todo}" step="50" style="width:90px" value="${Math.min(S.libCount || 300, st.todo) || 0}">
        <span>of ${st.todo}</span><button class="ghost tiny" id="l-all" ${st.todo ? '' : 'disabled'}>All</button>
        <span class="small muted" id="l-est"></span></div>
      <label style="margin-top:6px"><input type="checkbox" id="l-wait" ${S.libWait !== false ? 'checked' : ''}> If I hit my usage limit, wait and keep going (good for overnight or the gym)</label>
      <button id="l-go" style="margin-top:8px" ${!st.todo || busy || !S.settings.claude.ready ? 'disabled' : ''}>${busyKind('describe') ? 'Describing…' : 'Describe'}</button>
      <p class="small muted" style="margin:6px 0 0">Opus describes best; Haiku or Sonnet (Setup) are faster and use less of your limits. The app has to stay open while it runs.</p>
      ${st.failed ? '<button class="ghost tiny" id="l-retry">Try the unreadable ones again</button>' : ''}
      ${busyKind('describe') || busyKind('libscan') ? progressBar(busyKind('describe') ? 'describe' : 'libscan') : ''}
    </div></div></div>`;
  const grid = () => {
    const q = (S.libQ || '').toLowerCase().split(/\s+/).filter(Boolean);
    const hits = all.filter(c => q.every(w => (c.desc + ' ' + (c.tags || []).join(' ') + ' ' + c.date + ' ' + c.path).toLowerCase().includes(w)));
    $('#l-grid', el).innerHTML = hits.slice(0, 120).map(c => `<div class="thumb" title="${esc(c.path)}" data-show="${esc(c.path)}">${c.thumb ? `<img src="${api.fileUrl(c.thumb)}">` : ''}<div class="cap" style="white-space:normal">${esc(c.date)} · ${c.photo ? 'photo' : clock(c.dur)}<br>${esc(c.desc)}</div></div>`).join('');
    $('#l-more', el).textContent = hits.length > 120 ? `Showing 120 of ${hits.length}. Search to narrow it down.` : hits.length ? '' : all.length ? 'No matches.' : 'Nothing described yet.';
    $$('[data-show]', el).forEach(t => { t.onclick = () => call('shell:show', t.dataset.show); });
  };
  grid();
  $('#l-q', el).oninput = e => { S.libQ = e.target.value; grid(); };
  $('#l-scan', el).onclick = async () => { const r = runJob('library:scan', []); setTimeout(() => S.stage === 'library' && render(), 200); try { await r; } catch { /* toast shown */ } if (S.stage === 'library') render(); };
  const est = () => {
    const n = Math.max(0, Math.min(st.todo, +$('#l-count', el).value || 0));
    const sec = n * st.secPerClip;
    $('#l-est', el).textContent = n ? `about ${sec < 90 ? Math.round(sec) + ' s' : sec < 5400 ? Math.round(sec / 60) + ' min' : (sec / 3600).toFixed(1) + ' hours'}${st.measured ? '' : ' (a first guess; it learns the real speed as it goes)'}` : '';
  };
  est();
  $('#l-count', el).oninput = () => { S.libCount = +$('#l-count', el).value; est(); };
  $('#l-all', el).onclick = () => { $('#l-count', el).value = st.todo; S.libCount = st.todo; est(); };
  $('#l-wait', el).onchange = e => { S.libWait = e.target.checked; };
  $('#l-go', el).onclick = async () => {
    const n = Math.max(1, Math.min(st.todo, +$('#l-count', el).value || 0));
    const r = runJob('library:describe', [n, $('#l-wait', el).checked], { onProgress: () => {} }); setTimeout(() => S.stage === 'library' && render(), 200);
    try { const x = await r; toast(`Described ${x.described} clips${x.left ? `, ${x.left} to go` : ''}`); } catch { /* toast shown */ }
    if (S.stage === 'library') render();
  };
  if ($('#l-retry', el)) $('#l-retry', el).onclick = async () => { await call('library:retry'); render(); };
  if (busyKind('describe') && !S.libTimer) S.libTimer = setTimeout(() => { S.libTimer = null; if (S.stage === 'library' && !document.activeElement.matches('input')) render(); }, 30000);
};

// ---------- 1. title & thumbnail ----------
VIEWS.title = async el => {
  const p = S.project;
  const thumbs = await call('project:assets', S.dir, 'thumbnails');
  el.innerHTML = head('Title & thumbnail', 'What people click on first.') + `
  <div class="cols"><div>
    <div class="card"><label class="block">Working title<input id="t-title" data-p="workingTitle" placeholder="${esc(p.name)}"></label>
      <div class="row" style="margin-top:10px"><button class="ghost" id="t-ideas">Title ideas from Claude</button><span class="small muted">Reads your script.</span></div>
      <div class="list" id="t-list" style="margin-top:10px"></div></div>
    <div class="card"><h3>Notes</h3><p class="small muted">The idea, who it's for, thumbnail ideas. Claude reads this for title ideas.</p>${docEditor('brief.md', 10)}</div>
  </div><div>
    ${thumbEditorHtml()}
    <div class="thumbs">${thumbs.map(t => `<div class="thumb ${abs(p.thumbnail) === t.path ? 'sel' : ''}" data-th="${esc(t.path)}"><img src="${api.fileUrl(t.path)}"><div class="cap">${esc(t.name)}</div></div>`).join('')}</div>
  </div></div>${nextBtn('script', 'Script')}`;
  bind(el); bindDocs(el); wireThumbEditor(el);
  $('#t-ideas', el).onclick = async () => {
    const b = $('#t-ideas', el); b.disabled = true; b.textContent = 'Thinking…';
    try {
      await flushSave();
      const list = await call('claude:titles', S.dir);
      $('#t-list', el).innerHTML = list.map(t => `<div class="item"><span class="grow" style="white-space:normal">${esc(t)}</span><button class="ghost tiny" data-use="${esc(t)}">Use</button></div>`).join('');
      $$('[data-use]', el).forEach(u => { u.onclick = () => { p.workingTitle = u.dataset.use; $('#t-title', el).value = p.workingTitle; saveProject('workingTitle'); }; });
    } finally { b.disabled = false; b.textContent = 'Title ideas from Claude'; }
  };
  $('#t-imp', el).onclick = async () => {
    const f = await call('dialog:files', 'Thumbnail image', ['image']); if (!f.length) return;
    const [first] = await call('project:importAssets', S.dir, 'thumbnails', f);
    p.thumbnail = rel(first); Object.assign(thumbState(), { zoom: 1, x: 0, y: 0 }); saveProject('thumbnail', 'thumbEdit'); render();
  };
  $$('[data-th]', el).forEach(t => { t.onclick = () => { p.thumbnail = rel(t.dataset.th); Object.assign(thumbState(), { zoom: 1, x: 0, y: 0 }); saveProject('thumbnail', 'thumbEdit'); render(); }; });
};

// ---------- 2. script ----------
const words = t => String(t || '').replace(/[#>*_\-[\]]/g, ' ').split(/\s+/).filter(Boolean).length;
VIEWS.script = async el => {
  const count = () => { const w = words(S.docs['script.md']); return `${w} words · about ${clock(w / 150 * 60)} on camera`; };
  el.innerHTML = head('Script', 'Write it here, then film it.') + `
  <div class="cols"><div><div class="card">${docEditor('script.md', 26)}<div class="row" style="margin-top:8px"><span class="small muted" id="sc-count">${count()}</span></div></div></div>
  <div><div class="card"><h3>Notes from Claude</h3><p class="small muted">An honest read before you film: what to cut, what's unclear, whether the hook works.</p>
    <button id="sc-notes">Get notes</button><div class="ai-out" id="sc-out" style="margin-top:10px;${S.scriptNotes ? '' : 'display:none'}">${esc(S.scriptNotes || '')}</div></div>
    <div class="card"><h3>Filming</h3><p class="small muted">Film your talking head from this script and put the clips in one folder (for example D:\\Footage\\2026-12-20 My Video\\Camera A). Then go to Footage &amp; music.</p></div></div></div>
  ${nextBtn('footage', 'Footage & music')}`;
  bindDocs(el, () => { $('#sc-count', el).textContent = count(); });
  $('#sc-notes', el).onclick = async () => {
    const b = $('#sc-notes', el); b.disabled = true; b.textContent = 'Reading…';
    clearTimeout(docT['script.md']); await call('project:saveText', S.dir, 'script.md', S.docs['script.md'] || '');
    try { S.scriptNotes = await runJob('claude:scriptNotes', [S.dir]); const o = $('#sc-out', el); o.style.display = ''; o.textContent = S.scriptNotes; }
    catch { /* toast shown */ } finally { b.disabled = false; b.textContent = 'Get notes'; }
  };
};

// ---------- 3. footage & music ----------
VIEWS.footage = async el => {
  const p = S.project;
  const busy = busyKind('assemble') || busyKind('scan');
  const len = p.clips.reduce((a, c) => a + (c.duration || 0), 0);
  el.innerHTML = head('Footage & music', 'Point at the folder you filmed into, add your music, and put it together.') + `
  <div class="grid2"><div>
    <div class="card"><h3>Footage folder</h3>
      <div class="row"><input id="f-path" style="flex:1" placeholder="Paste a folder path, or press Browse" value="${esc(p.footageFolder || '')}">
        <button class="ghost" id="f-pick">Browse</button><button class="ghost" id="f-use">${p.footageFolder ? 'Rescan' : 'Use'}</button></div>
      <p class="small muted">Every video in the folder (and its subfolders) is used, in filename order, which is the order your camera recorded them.</p>
      <div class="list" style="max-height:340px;overflow:auto">${p.clips.map(c => `<div class="item"><span class="grow">${esc(c.name)}<div class="small muted">${clock(c.duration)} · ${c.width}×${c.height}${c.hasAudio ? '' : ' · no sound'}</div></span>
        ${p.clips.length > 1 ? `<select data-clipcam="${c.id}" title="Which camera this clip is from"><option value="main" ${c.camera !== 'side' ? 'selected' : ''}>Main camera</option><option value="side" ${c.camera === 'side' ? 'selected' : ''}>Other angle</option></select>` : ''}</div>`).join('')}</div>
      ${p.clips.length > 1 ? `<p class="small muted">${p.clips.some(c => c.camera === 'side') ? `${p.clips.filter(c => c.camera === 'side').length} clip(s) set as the other angle: the picture switches to them at cuts, with the main camera's sound.` : 'Filmed with two cameras? Set the second camera\'s clips to "Other angle". The app also spots them by their sound when you press Put it together.'}</p>` : ''}
      ${p.clips.length ? `<p class="small muted">${p.clips.length} clip${p.clips.length > 1 ? 's' : ''}, ${clock(len)} in total.</p>` : ''}
      <div id="f-cams"></div></div>
    <div class="card"><h3>Cutting</h3>
      <label><input type="checkbox" data-p="cut.pickTakes"> Clean up retakes and flubs</label>
      <p class="small muted" style="margin:2px 0 8px 24px">Claude reads what you said and keeps the best take of each part, dropping stumbles, restarts and repeats, so it plays as one smooth take. Follows your script if there is one. ${S.settings.elevenlabs.hasKey && S.settings.claude.ready ? '' : '<span class="warn">Needs Claude Code and your ElevenLabs key (Setup).</span>'}</p>
      <label><input type="checkbox" data-p="cut.removePauses"> Cut out pauses (jump cuts)</label>
      <div class="grid2" style="margin-top:8px">
        <label class="block">Cut pauses longer than (seconds)<input type="number" step="0.1" min="0.2" data-p="cut.minPause"></label>
        <label class="block">Keep around speech (seconds)<input type="number" step="0.05" min="0" data-p="cut.pad"></label>
        <label class="block">Silence level (dB, lower = only true silence)<input type="number" step="1" max="-10" min="-70" data-p="cut.noiseDb"></label>
      </div></div>
  </div><div>
    <div class="card"><h3>Music</h3><p class="small muted">Point at a folder with your songs. The app listens to each one (energy, tempo, quiet and big parts) so Claude can match songs to moments on the Layer 1 page. Until then they play in order.</p>
      ${p.music.length ? `<p class="small muted" style="margin:0 0 6px">Tick the songs to use. They play in this order (use ↑ ↓ to change it), or Claude places them when you Match music on the Layer 1 page.</p>` : ''}
      <div class="list" style="max-height:360px;overflow:auto">${(() => { const used = p.music.filter(m => !m.skip), rest = p.music.filter(m => m.skip); return [...used, ...rest].map(m => { const i = p.music.indexOf(m), u = used.indexOf(m); return `<div class="item ${m.skip ? 'off' : ''}">
        <input type="checkbox" data-muse="${i}" ${m.skip ? '' : 'checked'} title="Use this song">${!m.skip ? `<span class="pill">${u + 1}</span>` : ''}
        <span class="grow">${esc(m.name)}<div class="small muted" data-mfeel="${esc(m.src)}"></div></span><span class="small muted">${clock(m.duration)}</span>
        <button class="ghost tiny" data-mplay="${i}" title="Listen">▶</button>${!m.skip ? `<button class="ghost tiny" data-mmove="${i}:-1" ${u ? '' : 'disabled'} title="Play earlier">↑</button><button class="ghost tiny" data-mmove="${i}:1" ${u < used.length - 1 ? '' : 'disabled'} title="Play later">↓</button>` : ''}</div>`; }).join(''); })()}</div>
      <audio id="m-audio" controls style="width:100%;margin:6px 0;${p.music.length ? '' : 'display:none'}"></audio>
      <div class="row"><input id="m-path" style="flex:1" placeholder="Music folder: paste a path, or press Browse" value="${esc(p.musicFolder || '')}">
        <button class="ghost" id="m-pick">Browse</button><button class="ghost" id="m-use">${p.musicFolder ? 'Rescan' : 'Use'}</button></div>
      <p class="small muted" style="margin:4px 0 0">Every song in the folder is used where it is, nothing is copied. <a href="#" id="m-add">Or add single files</a></p>
      <hr>
      <label class="block"><span>Music level under your voice: <b id="m-vol">${p.musicMix.volume}</b></span><input type="range" min="0" max="60" step="1" data-p="musicMix.volume"></label>
      <label style="margin-top:8px"><input type="checkbox" data-p="musicMix.duck"> Dip the music while you talk</label>
      <div class="grid2" style="margin-top:8px"><label class="block">Fade in (s)<input type="number" min="0" step="0.5" data-p="musicMix.fadeIn"></label><label class="block">Fade out (s)<input type="number" min="0" step="0.5" data-p="musicMix.fadeOut"></label></div></div>
    <div class="card"><h3>Put it together</h3>
      <p class="small muted">${p.segments.length ? `Done before: ${p.segments.length} parts, ${clock(editLength(p))}. Doing it again starts the edit over from the footage (your notes stay, and Undo on the layer pages brings the old edit back).` : 'Cuts the pauses, joins the clips, lays the music under it, and builds a preview you can watch.'}</p>
      <button id="f-go" ${!p.clips.length || busy ? 'disabled' : ''}>${busyKind('assemble') ? 'Working…' : p.segments.length ? 'Put it together again' : 'Put it together'}</button>
      ${busyKind('assemble') ? progressBar('assemble') : ''}</div>
  </div></div>`;
  bind(el, inp => { if (inp.dataset.p === 'musicMix.volume') $('#m-vol', el).textContent = inp.value; });
  // folders: browse, or paste a path (handy when the folder dialog misbehaves)
  const useFolder = async (input, ch, label) => {
    const d = input.value.trim().replace(/^"|"$/g, '');
    if (!d) return toast(`Paste the ${label} folder's path first, or press Browse.`, true);
    if (!await call('path:check', d)) return toast(`Can't find that folder: ${d}`, true);
    setTimeout(() => S.stage === 'footage' && render(), 200);
    try { adopt(await runJob(ch, [S.dir, d])); } catch { /* toast shown */ }
    if (S.stage === 'footage') render();
  };
  const browse = async (input, title, start, ch, label) => {
    let d = null;
    try { d = await call('dialog:folder', title, start || undefined); } catch (e) { toast('The folder picker did not open. Paste the path into the box instead.', true); }
    if (d) { input.value = d; useFolder(input, ch, label); }
  };
  $('#f-pick', el).onclick = () => browse($('#f-path', el), 'Folder with your footage', p.footageFolder || (S.settings.footageRoots || [])[0], 'footage:set', 'footage');
  $('#f-use', el).onclick = () => useFolder($('#f-path', el), 'footage:set', 'footage');
  $('#f-path', el).onkeydown = e => { if (e.key === 'Enter') useFolder(e.target, 'footage:set', 'footage'); };
  $('#m-pick', el).onclick = () => browse($('#m-path', el), 'Folder with your music', p.musicFolder || p.footageFolder, 'music:folder', 'music');
  $('#m-use', el).onclick = () => useFolder($('#m-path', el), 'music:folder', 'music');
  $('#m-path', el).onkeydown = e => { if (e.key === 'Enter') useFolder(e.target, 'music:folder', 'music'); };
  $('#m-add', el).onclick = async e => {
    e.preventDefault();
    const f = await call('dialog:files', 'Music files', ['audio']); if (!f.length) return;
    await flushSave(); adopt(await call('music:add', S.dir, f)); render();
  };
  const songsKey = S.dir + '|' + p.music.map(m => m.src).join('|');
  const showFeel = list => {
    for (const t of list) {
      const d = $$('[data-mfeel]', el).find(x => x.dataset.mfeel === t.src); if (!d) continue;
      const big = t.sections.filter(x => x.label === 'peak').length, feel = t.energy < 30 ? 'calm' : t.energy < 55 ? 'medium energy' : 'high energy';
      d.textContent = `${t.bpm ? t.bpm + ' bpm · ' : ''}${feel}${big ? ` · ${big} big part${big > 1 ? 's' : ''}` : ''} · ${t.sections.map(x => x.label).join(' → ')}`;
    }
  };
  if (S.feel && S.feel.key === songsKey) showFeel(S.feel.list);
  else if (p.music.length && !busyKind('listen')) runJob('music:analyze', [S.dir]).then(list => {
    S.feel = { key: songsKey, list };
    if (S.stage !== 'footage') return;
    for (const t of list) {
      const d = $$('[data-mfeel]', el).find(x => x.dataset.mfeel === t.src); if (!d) continue;
      const big = t.sections.filter(x => x.label === 'peak').length, feel = t.energy < 30 ? 'calm' : t.energy < 55 ? 'medium energy' : 'high energy';
      d.textContent = `${t.bpm ? t.bpm + ' bpm · ' : ''}${feel}${big ? ` · ${big} big part${big > 1 ? 's' : ''}` : ''} · ${t.sections.map(x => x.label).join(' → ')}`;
    }
  }).catch(() => {});
  $$('[data-mplay]', el).forEach(b => { b.onclick = () => { const a = $('#m-audio', el); a.src = api.fileUrl(abs(p.music[+b.dataset.mplay].src)); a.play(); }; });
  // ticked songs first, in play order; moving swaps with the neighbouring ticked song
  const orderUsed = () => { p.music = [...p.music.filter(m => !m.skip), ...p.music.filter(m => m.skip)]; };
  $$('[data-muse]', el).forEach(b => { b.onchange = () => { const m = p.music[+b.dataset.muse]; if (b.checked) delete m.skip; else m.skip = true;
    // a newly ticked song goes to the end of the play order
    if (b.checked) { p.music = [...p.music.filter(x => !x.skip && x !== m), m, ...p.music.filter(x => x.skip)]; } else orderUsed();
    saveProject('music'); render(); }; });
  $$('[data-mmove]', el).forEach(b => { b.onclick = () => { orderUsed(); const [i0, d] = b.dataset.mmove.split(':').map(Number); const m = p.music[i0] ? p.music[i0] : null;
    const used = p.music.filter(x => !x.skip), u = used.indexOf(m), v = u + d; if (u < 0 || v < 0 || v >= used.length) return;
    [used[u], used[v]] = [used[v], used[u]]; p.music = [...used, ...p.music.filter(x => x.skip)]; saveProject('music'); render(); }; });
  $$('[data-clipcam]', el).forEach(sel => { sel.onchange = async () => { await flushSave(); adopt(await call('footage:clipCamera', S.dir, sel.dataset.clipcam, sel.value)); toast('Saved. Put it together again to use it.'); render(); }; });
  // cameras: with a second camera, cuts switch to it so jumps don't show
  call('footage:groups', S.dir).then(groups => {
    if (groups.length < 2 || S.stage !== 'footage') return;
    $('#f-cams', el).innerHTML = `<hr><h3 style="margin-top:6px">Cameras</h3><p class="small muted">The main camera's sound is used throughout. At cuts the picture switches to another camera, so jumps between takes don't show. The app lines the cameras up by their sound.</p>
      <div class="list">${groups.map(g => `<div class="item"><span class="grow">${esc(g.group)}<div class="small muted">${g.clips} clip${g.clips === 1 ? '' : 's'}, ${clock(g.seconds)}</div></span>
        <select data-cam="${esc(g.group)}"><option value="main" ${g.role === 'main' ? 'selected' : ''}>Main (front, its sound is used)</option><option value="side" ${g.role !== 'main' ? 'selected' : ''}>Other angle</option></select></div>`).join('')}</div>`;
    $$('[data-cam]', el).forEach(sel => { sel.onchange = async () => { await flushSave(); adopt(await call('footage:camera', S.dir, sel.dataset.cam, sel.value)); toast('Saved. Put it together again to use it.'); render(); }; });
  }).catch(() => {});
  $('#f-go', el).onclick = async () => {
    const run = runJob('footage:rescan', [S.dir]).then(r => { adopt(r); return runJob('edit:assemble', [S.dir]); });
    setTimeout(() => S.stage === 'footage' && render(), 300);
    try { const r = await run; adopt(r.project); toast(`Put together: ${clock(r.duration)}. Watch it and work through the layers.`); go('l1'); }
    catch { if (S.stage === 'footage') render(); }
  };
};

// ---------- 4. color ----------
VIEWS.color = async el => {
  const p = S.project;
  if (!p.clips.length || !p.segments.length) { el.innerHTML = head('Color', '') + `<div class="card"><p class="muted">Put the video together first.</p><button data-go="footage">Footage & music</button></div>`; return; }
  const { presets, keys, logs = {} } = await call('grade:presets');
  const LABEL = { exposure: 'Exposure', contrast: 'Contrast', saturation: 'Saturation', warmth: 'Warmth', tint: 'Tint (green ↔ magenta)', shadows: 'Shadows', highlights: 'Highlights', vignette: 'Vignette' };
  S.colorAt = S.colorAt ?? Math.min(editLength(p) / 3, 10);
  // with a second camera, each camera gets its own look (they rarely match out of the box)
  const twoCams = p.clips.some(c => c.camera === 'side');
  const cam = twoCams ? (S.colorCam || 'main') : 'main';
  const gKey = cam === 'side' ? 'gradeSide' : 'grade';
  if (cam === 'side' && !p.gradeSide) p.gradeSide = { ...(p.grade || {}) };
  const g = p[gKey] = p[gKey] || {};
  el.innerHTML = head('Color', 'Pick a look, then fine-tune. The preview and the final render use exactly this.') + `
  ${twoCams ? `<div class="card"><div class="row" style="align-items:center"><span>Grading:</span>
    <button class="${cam === 'main' ? '' : 'ghost'} tiny" data-cam="main">Main camera</button><button class="${cam === 'side' ? '' : 'ghost'} tiny" data-cam="side">Other angle</button>
    <span class="small muted" style="flex:1">${p.sideMatch && !p.sideMatch.off ? 'The other angle is matched to the main camera automatically, then gets the main camera\'s look.' : 'Each camera has its own look, so you can make them match.'}</span>${cam === 'side' && !(p.sideMatch && !p.sideMatch.off) ? '<button class="ghost tiny" id="c-copy">Copy the main camera\'s look</button>' : ''}</div>
    <div class="row" style="align-items:center;margin-top:8px"><button class="tiny" id="c-match" ${busyKind('preview') ? 'disabled' : ''}>${p.sideMatch ? 'Match the cameras again' : 'Match the other angle to the main camera'}</button>${p.sideMatch ? `<button class="ghost tiny" id="c-match-off">${p.sideMatch.off ? 'Turn matching back on' : 'Turn matching off'}</button>` : ''}<span class="small muted" style="flex:1">Compares the same moments from both cameras and evens out their color, a minute of the shoot at a time.</span></div></div>` : ''}
  <div class="cols"><div>
    <div class="card"><div class="grid2"><div><h4>Before</h4><img id="c-before" style="width:100%;border-radius:8px;background:#000;aspect-ratio:16/9;object-fit:contain"></div>
      <div><h4>After</h4><img id="c-after" style="width:100%;border-radius:8px;background:#000;aspect-ratio:16/9;object-fit:contain"></div></div>
      <label class="block" style="margin-top:10px"><span>Frame at <b id="c-atl">${clock(S.colorAt)}</b></span><input type="range" id="c-at" min="0" max="${Math.max(0.1, editLength(p) - 0.1).toFixed(1)}" step="0.1" value="${S.colorAt}"></label></div>
    <div class="row"><button id="c-apply" ${busyKind('preview') ? 'disabled' : ''}>Update the preview with this look</button><span class="small muted">${p.previewRevision === p.revision && !S.gradeChanged ? 'Preview is up to date.' : 'The preview still shows the old look.'}</span></div>
    ${busyKind('preview') ? progressBar('preview') : ''}
  </div><div>
    <div class="card"><h3>Looks</h3><div class="row">${Object.keys(presets).map(n => `<button class="ghost tiny" data-preset="${esc(n)}">${esc(n)}</button>`).join('')}</div></div>
    <div class="card"><h3>Adjust</h3>${keys.map(k => `<label class="block" style="margin-bottom:6px"><span>${LABEL[k]}: <b data-gv="${k}">${g[k] || 0}</b></span><input type="range" min="${k === 'vignette' ? 0 : -100}" max="100" step="1" data-g="${k}" value="${g[k] || 0}"></label>`).join('')}
      <div class="row" style="margin-top:8px"><button class="ghost tiny" id="c-reset">Reset</button></div></div>
    <div class="card"><h3>Camera log</h3><p class="small muted">Shot in a log profile? Pick it and the footage is converted to normal Rec.709 color with a soft film look, before the adjustments.</p>
      <div class="row"><select id="c-log"><option value="">Not log (normal video)</option>${Object.entries(logs).map(([k, n]) => `<option value="${k}" ${g.log === k ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
      ${g.log ? `<label class="block" style="margin-top:8px"><span>Exposure: <b id="c-stv">${(+g.stops || 0).toFixed(2)}</b> stops</span><input type="range" id="c-stops" min="-3" max="3" step="0.05" value="${+g.stops || 0}"></label>` : ''}</div>
    <div class="card"><h3>LUT</h3><p class="small muted">Optional .cube file (for example your camera's log-to-Rec.709 LUT). Applied before the adjustments.</p>
      <div class="row"><span class="small grow" style="flex:1">${g.lut ? esc(base(g.lut)) : '<span class="muted">None</span>'}</span><button class="ghost tiny" id="c-lut">Pick</button>${g.lut ? '<button class="ghost tiny" id="c-nolut">Clear</button>' : ''}</div></div>
  </div></div>${nextBtn('l1', 'Layer 1: Main cut & music')}`;
  let t = null, n = 0;
  const still = async which => {
    const r = await call('grade:still', S.dir, S.colorAt, which === 'before' ? {} : p[gKey], which, cam);
    return api.fileUrl(r.file) + '?t=' + r.t;
  };
  const refresh = (both) => {
    clearTimeout(t);
    t = setTimeout(async () => {
      const my = ++n;
      const [b, a] = await Promise.all([both ? still('before') : null, still('after')]);
      if (my !== n) return;
      if (b) $('#c-before', el).src = b;
      $('#c-after', el).src = a;
    }, 120);
  };
  refresh(true);
  const changed = () => { S.gradeChanged = true; saveProject(gKey); refresh(false); };
  $$('[data-cam]', el).forEach(b => { b.onclick = () => { S.colorCam = b.dataset.cam; render(); }; });
  if ($('#c-copy', el)) $('#c-copy', el).onclick = () => { p.gradeSide = { ...(p.grade || {}) }; S.gradeChanged = true; saveProject('gradeSide'); render(); };
  if ($('#c-match', el)) $('#c-match', el).onclick = async () => {
    const run = runJob('color:matchSide', [S.dir]); setTimeout(() => S.stage === 'color' && render(), 200);
    try { const r = await run; adopt(r.project); S.gradeChanged = false; toast('Cameras matched'); } catch { /* toast shown */ }
    if (S.stage === 'color') render();
  };
  if ($('#c-match-off', el)) $('#c-match-off', el).onclick = () => { p.sideMatch.off = !p.sideMatch.off; S.gradeChanged = true; saveProject('sideMatch'); render(); };
  $$('[data-g]', el).forEach(r => { r.oninput = () => { g[r.dataset.g] = +r.value; $(`[data-gv="${r.dataset.g}"]`, el).textContent = r.value; changed(); }; });
  $$('[data-preset]', el).forEach(b => { b.onclick = () => { const lut = g.lut; p[gKey] = { ...presets[b.dataset.preset], ...(lut ? { lut } : {}), ...(g.log ? { log: g.log, stops: g.stops } : {}) }; S.gradeChanged = true; saveProject(gKey); render(); }; });
  $('#c-reset', el).onclick = () => { p[gKey] = { ...(g.lut ? { lut: g.lut } : {}), ...(g.log ? { log: g.log } : {}) }; S.gradeChanged = true; saveProject(gKey); render(); };
  $('#c-at', el).oninput = e => { S.colorAt = +e.target.value; $('#c-atl', el).textContent = clock(S.colorAt); refresh(true); };
  $('#c-log', el).onchange = e => { if (e.target.value) g.log = e.target.value; else { delete g.log; delete g.stops; } changed(); render(); };
  if ($('#c-stops', el)) $('#c-stops', el).oninput = e => { g.stops = +e.target.value; $('#c-stv', el).textContent = (+e.target.value).toFixed(2); changed(); };
  $('#c-lut', el).onclick = async () => { const f = await call('dialog:files', 'LUT file', ['lut']); if (f.length) { g.lut = f[0]; changed(); render(); } };
  if ($('#c-nolut', el)) $('#c-nolut', el).onclick = () => { delete g.lut; changed(); render(); };
  $('#c-apply', el).onclick = async () => {
    const run = runJob('preview:build', [S.dir]); setTimeout(() => S.stage === 'color' && render(), 200);
    try { const r = await run; adopt(r.project); S.gradeChanged = false; toast('Preview updated'); } catch { /* toast shown */ }
    if (S.stage === 'color') render();
  };
};

// ---------- 5. the edit, in layers, then a final review ----------
// Layer 1 main cut + voice + music, 2 camera angles, 3 extra footage (b-roll and
// inserts), 4 touches (transitions, punch-ins). Each layer has its own notes, and
// Revise only changes that layer. Final review sees and changes everything.
const LAYERS = {
  l1: { key: 'main', title: 'Layer 1: Main cut & music', sub: 'The talking and the music. Trim parts, cut ums and uhs, pick the music.', next: ['l2', 'Layer 2: Camera angles'], ph: 'e.g. cut this sentence, music too loud here, start the song later' },
  l2: { key: 'angles', title: 'Layer 2: Camera angles', sub: 'Which camera shows each part. The sound always comes from the main camera.', next: ['l3', 'Layer 3: Extra footage'], ph: 'e.g. use the side angle for this whole story, stay on main here' },
  l3: { key: 'footage', title: 'Layer 3: Extra footage', sub: 'B-roll over what you say, and inserts (like photos over a song at the end).', next: ['l4', 'Layer 4: Touches'], ph: 'e.g. show the old house here, less b-roll in this part' },
  l4: { key: 'touches', title: 'Layer 4: Touches', sub: 'Transitions, punch-in zooms and small finishing touches.', next: ['review', 'Final review'], ph: 'e.g. punch in on this line, fade in from black here' },
  review: { key: null, title: 'Final review', sub: 'Watch the whole thing. Notes here can change any layer.', next: ['render', 'Render'], ph: 'Note at the current time, e.g. cut this sentence, music too loud here, warmer' }
};
const TIN = { cut: 'Cut', fade: 'Fade from black', dip: 'Dip to black', flash: 'White flash' };
const layerView = async (el, stg) => {
  const LY = LAYERS[stg], layer = LY.key, is = k => !layer || layer === k;
  const p = S.project;
  if (!p.segments.length) { el.innerHTML = head(LY.title, '') + `<div class="card"><p class="muted">Put the video together first.</p><button data-go="footage">Footage & music</button></div>`; return; }
  const hasPreview = await call('file:exists', S.dir + sep() + '.iapyx' + sep() + 'preview.mp4');
  const stale = p.previewRevision !== p.revision || S.gradeChanged || S.insChanged;
  // the timeline covers what plays after the talking too (inserts, end card)
  const T = editLength(p);
  const lay = p.previewLayout && Math.abs(p.previewLayout.talk - T) < 0.05 ? p.previewLayout : null;
  const extras = lay ? lay.extras || [] : [];
  const L = Math.max(T, lay ? lay.total : T);
  const mine = p.notes.filter(n => !layer || n.layer === layer);
  const open = mine.filter(n => n.resolvedIn == null);
  const working = busyKind('revise') || busyKind('preview') || busyKind('assemble') || busyKind('broll') || busyKind('score') || busyKind('fillers') || busyKind('touches');
  const twoCams = p.clips.some(c => c.camera === 'side');
  const notes = [...mine].sort((a, b) => a.t - b.t);
  const LNAME = { main: 'Layer 1', angles: 'Layer 2', footage: 'Layer 3', touches: 'Layer 4' };
  el.innerHTML = head(LY.title, LY.sub) + `
  <div class="cols"><div>
    ${stale ? `<div class="card" style="border-color:#4a3f2a"><div class="row"><span class="warn" style="flex:1">The preview is older than the edit${S.gradeChanged ? ' (the look changed)' : ''}. Notes need the current preview so their times line up.</span><button id="r-build" ${working ? 'disabled' : ''}>Update preview</button></div></div>` : ''}
    ${hasPreview ? `<video id="r-video" class="player" controls preload="auto" src="${api.fileUrl(S.dir + sep() + '.iapyx' + sep() + 'preview.mp4')}?v=${p.previewBuilt || 0}"></video>`
      : `<div class="card"><p class="muted">No preview yet.</p><button id="r-build2" ${working ? 'disabled' : ''}>Build preview</button></div>`}
    <div class="scrub" id="r-scrub" title="Click to jump. Each block is one part of the edit.">
      ${(() => { let a = 0; return p.segments.map((s, i) => { const w = segLen(s) / L * 100; const h = `<div class="seg ${i % 2 ? 'b' : ''} ${s.angle === 'side' ? 'side' : ''} ${s.fx ? 'fx' : ''}" title="${s.angle === 'side' ? 'Other camera angle' : ''}${s.fx ? ' ' + (s.fx.tin ? TIN[s.fx.tin] : '') + (s.fx.zoom ? ' zoom ' + s.fx.zoom + '%' : '') : ''}" style="left:${a / L * 100}%;width:${w}%"></div>`; a += segLen(s); return h; }).join(''); })()}
      ${notes.map(n => `<div class="mark ${n.resolvedIn != null ? 'done' : ''}" style="left:${Math.min(100, n.t / L * 100)}%${n.end != null ? `;width:${Math.max(0.4, (n.end - n.t) / L * 100)}%` : ''}" data-seek="${n.t}" title="${esc(n.text)}"></div>`).join('')}
      ${extras.map(x => `<div class="seg extra" title="${esc(x.name)}" style="left:${x.at / L * 100}%;width:${x.len / L * 100}%"><span>${esc(x.name)}</span></div>`).join('')}
      <div class="sel" id="r-sel" style="display:none"></div><div id="r-blane"></div><div id="r-mlane"></div><div class="head" id="r-head"></div>
    </div>
    <div class="row small muted" style="margin:4px 0 10px"><span id="r-time">0:00.0 / ${fmt(L)}</span><span style="flex:1"></span>
      <span><span class="kbd">N</span> note here <span class="kbd">I</span>/<span class="kbd">O</span> mark start/end <span class="kbd">X</span> cut marked part <span class="kbd">Space</span> play <span class="kbd">J</span>/<span class="kbd">L</span> 5 s</span></div>
    <div class="card" id="r-part"></div>
    <div class="card"><div class="row top"><textarea id="r-note" rows="2" style="flex:1" placeholder="${layer ? 'Note for this layer at the current time, ' : ''}${esc(LY.ph)}"></textarea>
      <div style="display:flex;flex-direction:column;gap:6px"><button id="r-add">Add note at <span id="r-at">0:00.0</span></button><button class="ghost tiny" id="r-cut" disabled>Cut marked part</button></div></div>
      <p class="small muted" id="r-mark" style="margin:6px 0 0">Tip: press I and O to mark a stretch, then your note covers that stretch, or press X to cut it right away.</p></div>
  </div><div>
    ${layer === 'footage' ? `<div class="card"><h3>B-roll <span class="pill">${(p.broll || []).length}</span></h3>
      <p class="small muted">Clips from your footage library that cover the talking head while you keep talking. Find b-roll fills the whole video; Add b-roll here (under the video) fills just the part you're on.</p>
      <div class="list" id="r-broll" style="max-height:32vh;overflow:auto"></div>
      <input id="r-bask" style="width:100%;margin:6px 0" placeholder="Optional: what you want, e.g. more drone footage, nothing in the first minute">
      <button class="ghost" id="r-bfind" style="width:100%" ${working || stale || !S.settings.claude.ready ? 'disabled' : ''}>${busyKind('broll') ? 'Finding b-roll…' : (p.broll || []).length ? 'Find more b-roll' : 'Find b-roll'}</button>
      <p class="small muted" style="margin:6px 0 0" id="r-bnote"></p>
      ${busyKind('broll') ? progressBar('broll') : ''}</div>` : ''}
    ${layer === 'footage' ? `<div class="card" id="r-inserts"></div>` : ''}
    ${layer === 'main' ? `<div class="card"><h3>Ums and uhs${S.fillers && S.fillers.dir === S.dir ? ` <span class="pill">${S.fillers.list.length}</span>` : ''}</h3>
      <p class="small muted">Lists every um, uh and erm with the words around it. Play each one and tick the ones to cut; the rest stay. Undo brings cut ones back.</p>
      <div class="list" id="r-flist" style="max-height:34vh;overflow:auto"></div>
      <div class="row" style="margin-top:6px"><button class="ghost" id="r-ffind" style="flex:1" ${working ? 'disabled' : ''}>${busyKind('fillers') ? 'Working…' : S.fillers && S.fillers.dir === S.dir ? 'Find them again' : 'Find ums and uhs'}</button>
        <button id="r-fcut" style="flex:1" disabled>Cut ticked</button></div>
      ${busyKind('fillers') ? progressBar('fillers') : ''}</div>` : ''}
    ${layer === 'angles' ? `<div class="card"><h3>Camera angles</h3><p class="small muted">${twoCams ? `${p.segments.filter(x => x.angle === 'side').length} of ${p.segments.length} parts use the other angle (shown lighter on the bar under the video). Switch any part with the box under the video.` : 'Only one camera is set up. If you filmed with two, press Find the other angle, or set the second camera on Footage & music.'}</p>
      <button class="ghost" id="r-angles" style="width:100%" ${working ? 'disabled' : ''} title="Find the second camera, line it up by sound, and switch to it at cuts">${twoCams ? 'Redo camera angles automatically' : 'Find the other angle'}</button>
      ${twoCams ? `<p class="small muted" style="margin:6px 0 0">To make the two cameras' colors match, use the Other angle switch on the <a href="#" data-go="color">Color</a> page.</p>` : ''}
      ${busyKind('assemble') ? progressBar('assemble') : ''}</div>` : ''}
    ${layer === 'touches' ? `<div class="card"><h3>Touches <span class="pill">${p.segments.filter(x => x.fx).length}</span></h3>
      <p class="small muted">Set a transition and a punch-in zoom for the part you're on with the box under the video, or let Claude suggest them from what you say.</p>
      <div class="list" id="r-fxlist" style="max-height:28vh;overflow:auto"></div>
      <input id="r-task" style="width:100%;margin:6px 0" placeholder="Optional: e.g. punch in on the jokes, keep the intro clean">
      <button class="ghost" id="r-tsuggest" style="width:100%" ${working || !S.settings.claude.ready ? 'disabled' : ''}>${busyKind('touches') ? 'Adding touches…' : 'Suggest touches'}</button>
      ${busyKind('touches') ? progressBar('touches') : ''}</div>` : ''}
    <div class="card"><h3>Notes <span class="pill">${open.length} open</span></h3>
      <div class="list" style="max-height:44vh;overflow:auto">${notes.length ? notes.map(n => `<div class="item note ${n.resolvedIn != null ? 'done' : ''}" style="align-items:flex-start">
        <a href="#" data-seek="${n.t}" class="small" style="min-width:52px">${fmt(n.t)}${n.end != null ? '<br>–' + fmt(n.end) : ''}</a>
        <span class="grow" style="white-space:normal">${!layer && n.layer ? `<span class="pill">${LNAME[n.layer]}</span> ` : ''}<span data-edit="${n.id}">${esc(n.text)}</span>${n.reply ? `<div class="small ${n.resolvedIn != null ? 'ok' : 'warn'}" style="margin-top:3px">${n.resolvedIn != null ? '✓' : '•'} ${esc(n.reply)}</div>` : ''}</span>
        <span style="display:flex;flex-direction:column;gap:4px">${n.resolvedIn != null ? `<button class="ghost tiny" data-reopen="${n.id}">Reopen</button>` : `<button class="ghost tiny" data-done="${n.id}">Done</button>`}<button class="ghost tiny" data-del="${n.id}">Delete</button></span></div>`).join('') : `<p class="muted small">No notes on ${layer ? 'this layer' : 'the video'} yet. Play it and press N where something should change.</p>`}</div>
      <button id="r-revise" style="width:100%;margin-top:8px" ${!open.length || working || stale || !S.settings.claude.ready ? 'disabled' : ''}>${busyKind('revise') ? 'Claude is revising…' : `Revise from ${open.length} note${open.length === 1 ? '' : 's'}`}</button>
      <p class="small muted" style="margin:6px 0 0">${!S.settings.claude.ready ? 'Set up Claude Code in Setup to revise from notes.' : stale ? 'Update the preview first.' : layer ? `Claude changes only this layer to match these notes, then rebuilds the preview.` : 'Claude changes any layer (cut, angles, b-roll, music, color) to match your notes, then rebuilds the preview.'}</p>
      ${busyKind('revise') || busyKind('preview') ? progressBar(busyKind('revise') ? 'revise' : 'preview') : ''}
    </div>
    ${layer === 'main' ? `<div class="card"><h3>Music <span class="pill">${(p.musicPlan || []).length ? `${p.musicPlan.length} cue${p.musicPlan.length === 1 ? '' : 's'}` : 'in order'}</span></h3>
      <p class="small muted">${(p.musicPlan || []).length ? 'Claude placed your songs to fit each moment. Notes can change it (e.g. "different song here", "let the music swell").' : 'Right now your songs simply play in order under the whole video. Match music lets Claude pick which song, and which part of it, goes where.'}</p>
      <div class="list" id="r-cues" style="max-height:28vh;overflow:auto"></div>
      <input id="r-mask" style="width:100%;margin:6px 0" placeholder="Optional: e.g. keep it quiet until the turn, end on the upbeat song">
      <div class="row"><button class="ghost" id="r-mscore" style="flex:1" ${working || !(p.music || []).some(m => !m.skip) || !S.settings.claude.ready ? 'disabled' : ''}>${busyKind('score') ? 'Matching music…' : (p.musicPlan || []).length ? 'Match music again' : 'Match music to the video'}</button>
        ${(p.musicPlan || []).length ? `<button class="ghost tiny" id="r-mclear" ${working ? 'disabled' : ''}>Songs in order</button>` : ''}</div>
      <p class="small muted" style="margin:6px 0 0">${!(p.music || []).some(m => !m.skip) ? 'Tick songs on the Footage & music page first.' : !S.settings.claude.ready ? 'Set up Claude Code in Setup.' : 'The app measures each song (energy, tempo, quiet and big parts), then Claude reads that with your words and frames from the cut.'}</p>
      ${busyKind('score') ? progressBar('score') : ''}</div>` : ''}
    ${p.lastRevision ? `<div class="card"><h3>Last revision</h3><p class="small">${esc(p.lastRevision.summary || '')}</p></div>` : ''}
    <div class="card"><div class="row"><span class="small muted" style="flex:1">Version ${p.revision} · ${p.segments.length} parts · ${clock(L)}</span><button class="ghost tiny" id="r-undo" ${(p.history || []).length && !working ? '' : 'disabled'}>Undo last change</button></div>
      ${(p.history || []).length ? `<p class="small muted" style="margin:6px 0 0">Undo goes back to: ${esc(p.history.at(-1).label)}</p>` : ''}</div>
  </div></div>${nextBtn(LY.next[0], LY.next[1])}`;

  const v = $('#r-video', el);
  const mark = S.mark = S.mark || {};
  const showMark = () => {
    const s = $('#r-sel', el);
    if (mark.in != null && mark.out != null && mark.out > mark.in) {
      s.style.display = ''; s.style.left = mark.in / L * 100 + '%'; s.style.width = (mark.out - mark.in) / L * 100 + '%';
      $('#r-mark', el).innerHTML = `Marked ${fmt(mark.in)} to ${fmt(mark.out)} (${(mark.out - mark.in).toFixed(1)} s). Your next note covers it, or press X to cut it. <a href="#" id="r-unmark">Clear</a>`;
      $('#r-unmark', el).onclick = e => { e.preventDefault(); S.mark = {}; render(); };
      $('#r-cut', el).disabled = !!working;
    } else s.style.display = 'none';
  };
  showMark();
  const now = () => (v ? v.currentTime : 0);
  // fine-tune the part under the playhead
  let partIdx = -1;
  const showPart = force => {
    const ex = now() >= T ? extras.find(x => now() >= x.at && now() < x.at + x.len) || extras[extras.length - 1] : null;
    if (ex) {
      if (partIdx === -2 && !force) return;
      partIdx = -2;
      $('#r-part', el).innerHTML = `<div class="row" style="align-items:center"><b>${esc(ex.name)}</b><span class="small muted">${fmt(ex.at)}–${fmt(ex.at + ex.len)} · after the talking</span><span style="flex:1"></span>${ex.name !== 'Fundraiser end card' ? '<a href="#" data-go="l3" class="small">Change it on Layer 3</a>' : '<a href="#" data-go="render" class="small">Change it on Render</a>'}</div>`;
      return;
    }
    let a = 0, i = 0;
    for (; i < p.segments.length - 1 && a + segLen(p.segments[i]) <= now(); i++) a += segLen(p.segments[i]);
    if (i === partIdx && !force) return;
    partIdx = i;
    const sg = p.segments[i], side = sg.angle === 'side';
    $('#r-part', el).innerHTML = `<div class="row" style="align-items:center;flex-wrap:wrap;gap:6px"><b>Part ${i + 1} of ${p.segments.length}</b>
      <span class="small muted">${fmt(a)}–${fmt(a + segLen(sg))} · ${side ? 'other angle' : 'main camera'}</span><span style="flex:1"></span>
      ${is('main') ? `<span class="small">Start</span><button class="ghost tiny" data-fine="dIn:-0.1" title="Start 0.1 s earlier">◀ 0.1</button><button class="ghost tiny" data-fine="dIn:0.1" title="Start 0.1 s later">0.1 ▶</button>
      <span class="small">End</span><button class="ghost tiny" data-fine="dOut:-0.1" title="End 0.1 s earlier">◀ 0.1</button><button class="ghost tiny" data-fine="dOut:0.1" title="End 0.1 s later">0.1 ▶</button>` : ''}
      ${twoCams && is('angles') ? `<button class="ghost tiny" data-fine="angle:${side ? 'main' : 'side'}">${side ? 'Use main camera' : 'Use other angle'}</button>` : ''}
      ${is('main') ? `<button class="ghost tiny" data-fine="remove:1" title="Cut this part out">Remove part</button>` : ''}
      ${is('footage') ? `<button class="ghost tiny" id="r-bhere" ${working || stale || !S.settings.claude.ready ? 'disabled' : ''} title="Claude picks clips from your footage library that match what you say in this part">Add b-roll here</button><button class="ghost tiny" id="r-bown" ${working ? 'disabled' : ''} title="Put a video or photo of yours (e.g. a screen recording) over the talking from here">Add my own clip here</button>` : ''}
      ${is('touches') ? `<label class="small">Comes in with <select id="r-tin">${Object.entries(TIN).map(([k, l]) => `<option value="${k}" ${((sg.fx || {}).tin || 'cut') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="small">Zoom <select id="r-zoom">${[0, 8, 12, 20, 30].map(z => `<option value="${z}" ${((sg.fx || {}).zoom || 0) === z ? 'selected' : ''}>${z ? z + '%' : 'none'}</option>`).join('')}</select></label>` : ''}</div>`;
    $$('[data-fine]', el).forEach(b => { b.onclick = async () => {
      const [k, val] = b.dataset.fine.split(':');
      try { S.reviewT = now(); adopt(await call('edit:segment', S.dir, partIdx, { [k]: k === 'angle' ? val : +val })); toast('Changed. Update the preview to see it (Undo goes back).'); render(); }
      catch (e) { toast(cleanErr(e), true); }
    }; });
    const setFx = async ch => { try { S.reviewT = now(); adopt(await call('edit:segment', S.dir, partIdx, { fx: ch })); toast('Changed. Update the preview to see it (Undo goes back).'); render(); } catch (e) { toast(cleanErr(e), true); } };
    if ($('#r-tin', el)) $('#r-tin', el).onchange = e => setFx({ tin: e.target.value });
    if ($('#r-zoom', el)) $('#r-zoom', el).onchange = e => setFx({ zoom: +e.target.value });
    if ($('#r-bown', el)) $('#r-bown', el).onclick = async () => {
      const [file] = await call('dialog:files', 'A video or photo to show here', ['video', 'image']); if (!file) return;
      try { S.reviewT = now(); adopt(await call('broll:addFile', S.dir, { file, at: now() })); toast('Added from here. Update the preview to see it.'); render(); } catch (e) { toast(cleanErr(e), true); }
    };
    const bh = $('#r-bhere', el);
    if (bh) bh.onclick = () => findBroll(`Add 1 or 2 b-roll clips between ${fmt(a)} and ${fmt(a + segLen(sg))} (part ${i + 1}) that match what I say there. Keep all the b-roll already placed.` + ($('#r-bask', el) && $('#r-bask', el).value.trim() ? ' Also: ' + $('#r-bask', el).value.trim() : ''));
  };
  const findBroll = async ask => {
    S.reviewT = now();
    const run = runJob('broll:find', [S.dir, ask]); setTimeout(() => S.stage === stg && render(), 200);
    try { const r = await run; adopt(r.project); toast(r.summary || `${r.count} b-roll clips placed`); } catch { await reloadProject(); }
    if (S.stage === stg) render();
  };
  showPart(true);
  const tick = () => { showPart(); $('#r-time', el).textContent = `${fmt(now())} / ${fmt(L)}`; $('#r-at', el).textContent = fmt(now()); $('#r-head', el).style.left = Math.min(100, now() / L * 100) + '%'; };
  // previews built before the timeline knew about inserts: measure what's after the talking
  if (v && !lay && !stale) v.onloadedmetadata = () => { if (v.duration > T + 0.5 && S.stage === stg) { p.previewLayout = { talk: T, extras: [{ name: 'After the talking', at: T, len: v.duration - T }], total: v.duration }; S.reviewT = v.currentTime || S.reviewT; render(); } };
  if (v) { v.ontimeupdate = tick; v.onseeked = tick; if (S.reviewT) v.currentTime = S.reviewT; v.onpause = () => { S.reviewT = v.currentTime; }; }
  const seek = t => { if (v) { v.currentTime = Math.max(0, Math.min(L, +t)); tick(); } };
  $$('[data-seek]', el).forEach(a => { a.onclick = e => { e.preventDefault(); e.stopPropagation(); seek(a.dataset.seek); }; });
  $('#r-scrub', el).onclick = e => { const r = e.currentTarget.getBoundingClientRect(); seek((e.clientX - r.left) / r.width * L); };

  const addNote = () => {
    const text = $('#r-note', el).value.trim(); if (!text) return $('#r-note', el).focus();
    const n = { id: uid(), t: +now().toFixed(2), text, at: new Date().toISOString(), revision: p.revision, ...(layer ? { layer } : {}) };
    if (mark.in != null && mark.out > mark.in) { n.t = +mark.in.toFixed(2); n.end = +mark.out.toFixed(2); S.mark = {}; }
    p.notes.push(n); saveProject('notes'); S.reviewT = now(); render();
  };
  $('#r-add', el).onclick = addNote;
  $('#r-note', el).onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addNote(); } if (e.key === 'Escape') e.target.blur(); };
  $('#r-note', el).onfocus = () => { if (v && !v.paused) v.pause(); };
  const cutMarked = async () => {
    if (!(mark.out > mark.in)) return;
    await flushSave();
    adopt(await call('edit:cut', S.dir, mark.in, mark.out)); S.mark = {}; S.reviewT = mark.in;
    toast('Cut. Update the preview to see it.'); render();
  };
  $('#r-cut', el).onclick = cutMarked;
  // keyboard: only when not typing
  if (S.reviewKeys) document.removeEventListener('keydown', S.reviewKeys);
  S.reviewKeys = e => {
    if (S.stage !== stg || e.target.matches('input,textarea,select') || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'n') { e.preventDefault(); $('#r-note', el).focus(); }
    else if (k === ' ' && v) { e.preventDefault(); v.paused ? v.play() : v.pause(); }
    else if (k === 'j') seek(now() - 5); else if (k === 'l') seek(now() + 5);
    else if (k === 'i') { mark.in = now(); if (mark.out != null && mark.out <= mark.in) delete mark.out; showMark(); toast(`Start marked at ${fmt(mark.in)}`); }
    else if (k === 'o') { mark.out = now(); if (mark.in == null || mark.in >= mark.out) mark.in = Math.max(0, mark.out - 2); showMark(); }
    else if (k === 'x') cutMarked();
  };
  document.addEventListener('keydown', S.reviewKeys);

  $$('[data-del]', el).forEach(b => { b.onclick = () => { p.notes = p.notes.filter(n => n.id !== b.dataset.del); saveProject('notes'); render(); }; });
  $$('[data-done]', el).forEach(b => { b.onclick = () => { const n = p.notes.find(x => x.id === b.dataset.done); n.resolvedIn = p.revision; saveProject('notes'); render(); }; });
  $$('[data-reopen]', el).forEach(b => { b.onclick = () => { const n = p.notes.find(x => x.id === b.dataset.reopen); delete n.resolvedIn; saveProject('notes'); render(); }; });
  $$('[data-edit]', el).forEach(s => { s.ondblclick = async () => { const n = p.notes.find(x => x.id === s.dataset.edit); const t = await ask('Edit note', '', n.text); if (t) { n.text = t; saveProject('notes'); render(); } }; s.title = 'Double-click to edit'; });

  const rebuild = async () => {
    const run = runJob('preview:build', [S.dir]); setTimeout(() => S.stage === stg && render(), 200);
    try { const r = await run; adopt(r.project); S.gradeChanged = false; S.insChanged = false; } catch { /* toast shown */ }
    if (S.stage === stg) render();
  };
  if ($('#r-build', el)) $('#r-build', el).onclick = rebuild;
  if ($('#r-build2', el)) $('#r-build2', el).onclick = rebuild;
  $('#r-revise', el).onclick = async () => {
    const run = layer === 'touches' ? runJob('touches:suggest', [S.dir, '', true]) : runJob('edit:revise', [S.dir, layer]); setTimeout(() => S.stage === stg && render(), 200);
    try { const r = await run; adopt(r.project); toast(r.summary || 'Revised'); } catch { await reloadProject(); }
    if (S.stage === stg) render();
  };
  // b-roll list and lane
  const [broll, trs] = await Promise.all([call('broll:list', S.dir), call('transcript:status', S.dir)]);
  $('#r-blane', el).innerHTML = broll.map(b => `<div class="blane" style="left:${b.at / L * 100}%;width:${Math.max(0.4, b.dur / L * 100)}%" data-seek="${b.at}" title="${esc(b.desc || '')}"></div>`).join('');
  $$('#r-blane [data-seek]', el).forEach(a => { a.onclick = e => { e.stopPropagation(); seek(a.dataset.seek); }; });
  if ($('#r-broll', el)) { $('#r-broll', el).innerHTML = broll.map(b => `<div class="item" style="align-items:flex-start">${b.thumb ? `<img src="${api.fileUrl(b.thumb)}" style="width:72px;border-radius:4px">` : ''}
    <span class="grow" style="white-space:normal"><a href="#" data-bseek="${b.at}" class="small">${fmt(b.at)}</a> <span class="small">${esc(b.desc || base(b.src))}</span><div class="small muted">${esc(b.why || '')}</div></span>
    <button class="ghost tiny" data-bdel="${b.id}">Remove</button></div>`).join('') || '<p class="small muted">None yet.</p>';
  $$('[data-bseek]', el).forEach(a => { a.onclick = e => { e.preventDefault(); seek(a.dataset.bseek); }; });
  $$('[data-bdel]', el).forEach(b => { b.onclick = async () => { adopt(await call('broll:remove', S.dir, b.dataset.bdel)); toast('Removed. Update the preview to see it.'); render(); }; });
  $('#r-bnote', el).textContent = !S.settings.elevenlabs.hasKey && trs.have < trs.clips ? 'Add your ElevenLabs key in Setup: it transcribes your clips so b-roll lands on the right words.'
    : trs.have < trs.clips ? 'Your clips get transcribed first (ElevenLabs), once.' : 'Uses your footage library and your transcript. Notes can ask for b-roll changes too.';
  $('#r-bfind', el).onclick = () => findBroll($('#r-bask', el).value.trim()); }
  if ($('#r-inserts', el)) insertsCard($('#r-inserts', el), working);
  if ($('#r-flist', el)) {
    const F = S.fillers && S.fillers.dir === S.dir ? S.fillers : null;
    const fresh = F && F.revision === p.revision;
    const tick = () => { const n = F ? F.list.filter(x => F.cut.has(x.key)).length : 0; $('#r-fcut', el).disabled = !n || !!working || !fresh; $('#r-fcut', el).textContent = `Cut ${n} ticked`; };
    if (!F) $('#r-flist', el).innerHTML = '';
    else if (!fresh) $('#r-flist', el).innerHTML = '<p class="small warn">The edit changed since this list was made. Press Find them again.</p>';
    else {
      $('#r-flist', el).innerHTML = F.list.length ? `<div class="row small" style="margin-bottom:4px"><a href="#" id="r-fall">Tick all</a><a href="#" id="r-fnone">Untick all</a></div>` + F.list.map(x => `<div class="item" style="align-items:flex-start">
        <input type="checkbox" data-fkey="${esc(x.key)}" ${F.cut.has(x.key) ? 'checked' : ''} title="Cut this one">
        <a href="#" data-fplay="${x.at}" class="small" style="min-width:48px" title="Play from just before it">▶ ${fmt(x.at)}</a>
        <span class="grow small" style="white-space:normal"><span class="muted">…${esc(x.before)}</span> <b>${esc(x.word)}</b> <span class="muted">${esc(x.after)}…</span></span></div>`).join('') : '<p class="small muted">No ums or uhs found.</p>';
      $$('[data-fkey]', el).forEach(c => { c.onchange = () => { c.checked ? F.cut.add(c.dataset.fkey) : F.cut.delete(c.dataset.fkey); tick(); }; });
      $$('[data-fplay]', el).forEach(a => { a.onclick = e => { e.preventDefault(); seek(Math.max(0, +a.dataset.fplay - 1.5)); if (v) v.play(); }; });
      if ($('#r-fall', el)) { $('#r-fall', el).onclick = e => { e.preventDefault(); F.list.forEach(x => F.cut.add(x.key)); render(); }; $('#r-fnone', el).onclick = e => { e.preventDefault(); F.cut.clear(); render(); }; }
    }
    tick();
    $('#r-ffind', el).onclick = async () => {
      const run = runJob('edit:fillersFind', [S.dir]); setTimeout(() => S.stage === stg && render(), 200);
      try { const r = await run; S.fillers = { dir: S.dir, list: r.list, revision: r.revision, cut: new Set() }; await reloadProject(); toast(r.list.length ? `${r.list.length} found. Play them and tick the ones to cut.` : 'No ums or uhs found.'); } catch { /* toast shown */ }
      if (S.stage === stg) render();
    };
    $('#r-fcut', el).onclick = async () => {
      S.reviewT = now();
      const run = runJob('edit:fillersCut', [S.dir, [...F.cut]]); setTimeout(() => S.stage === stg && render(), 200);
      try { const r = await run; adopt(r.project); S.fillers = null; toast(`Cut ${r.count}. The rest stay in.`); } catch { await reloadProject(); }
      if (S.stage === stg) render();
    };
  }
  if ($('#r-fxlist', el)) {
    let acc = 0;
    $('#r-fxlist', el).innerHTML = p.segments.map((sg, i) => { const at = acc; acc += segLen(sg); return sg.fx ? `<div class="item" style="align-items:flex-start"><a href="#" data-fxseek="${at + 0.05}" class="small" style="min-width:52px">${fmt(at)}</a>
      <span class="grow" style="white-space:normal"><span class="small">Part ${i + 1}: ${[sg.fx.tin && TIN[sg.fx.tin], sg.fx.zoom && `zoom ${sg.fx.zoom}%`].filter(Boolean).join(', ')}</span>${sg.fx.why ? `<div class="small muted">${esc(sg.fx.why)}</div>` : ''}</span></div>` : ''; }).join('') || '<p class="small muted">None yet.</p>';
    $$('[data-fxseek]', el).forEach(a => { a.onclick = e => { e.preventDefault(); seek(a.dataset.fxseek); }; });
    $('#r-tsuggest', el).onclick = async () => {
      const run = runJob('touches:suggest', [S.dir, $('#r-task', el).value.trim(), false]); setTimeout(() => S.stage === stg && render(), 200);
      try { const r = await run; adopt(r.project); toast(r.summary || 'Touches added'); } catch { await reloadProject(); }
      if (S.stage === stg) render();
    };
  }

  // music cues
  const cues = await call('music:cues', S.dir);
  $('#r-mlane', el).innerHTML = cues.map((c, i) => `<div class="mlane ${i % 2 ? 'b' : ''}" style="left:${c.at / L * 100}%;width:${Math.max(0.4, (c.end - c.at) / L * 100)}%" data-seek="${c.at}" title="${esc(c.name)}: ${esc(c.why || '')}"></div>`).join('');
  $$('#r-mlane [data-seek]', el).forEach(a => { a.onclick = e => { e.stopPropagation(); seek(a.dataset.seek); }; });
  if ($('#r-cues', el)) { $('#r-cues', el).innerHTML = cues.map(c => `<div class="item" style="align-items:flex-start"><a href="#" data-mseek="${c.at}" class="small" style="min-width:52px">${fmt(c.at)}<br>–${fmt(c.end)}</a>
    <span class="grow" style="white-space:normal"><span class="small">${esc(c.name.replace(/\.[^.]+$/, ''))}</span> <span class="small muted">from ${fmt(c.trackIn)}${c.level !== 100 ? ` · ${Math.round(c.level)}%` : ''}</span><div class="small muted">${esc(c.why || '')}</div></span></div>`).join('');
  $$('[data-mseek]', el).forEach(a => { a.onclick = e => { e.preventDefault(); seek(a.dataset.mseek); }; });
  $('#r-mscore', el).onclick = async () => {
    const run = runJob('music:score', [S.dir, $('#r-mask', el).value.trim()]); setTimeout(() => S.stage === stg && render(), 200);
    try { const r = await run; adopt(r.project); toast(r.summary || 'Music matched'); } catch { await reloadProject(); }
    if (S.stage === stg) render();
  };
  }
  if ($('#r-mclear', el)) $('#r-mclear', el).onclick = async () => { adopt(await call('music:clear', S.dir)); toast('Songs play in order again. Update the preview to hear it.'); render(); };

  if ($('#r-angles', el)) $('#r-angles', el).onclick = async () => {
    const run = runJob('edit:angles', [S.dir]); setTimeout(() => S.stage === stg && render(), 200);
    try { const r = await run; adopt(r.project); toast(S.project.lastRevision ? S.project.lastRevision.summary : 'Done'); } catch { await reloadProject(); }
    if (S.stage === stg) render();
  };
  $('#r-undo', el).onclick = async () => { await flushSave(); adopt(await call('edit:undo', S.dir)); toast('Undone. Update the preview to see it.'); render(); };
};
for (const k of Object.keys(LAYERS)) VIEWS[k] = el => layerView(el, k);

// Layer 3 inserts: full-screen runs of photos and clips after the talking, each over
// a song of yours (or the clips' own sound). Played in this order, before the end card.
function insertsCard(box, working) {
  const p = S.project;
  p.inserts = p.inserts || [];
  const sel = p.inserts.find(x => x.id === S.insSel) || p.inserts[0];
  const changed = () => { S.insChanged = true; saveProject('inserts'); };
  box.innerHTML = `<h3>Inserts <span class="pill">${p.inserts.length}</span></h3>
    <p class="small muted">Full-screen photos or clips that play after you finish talking, over one of your songs. For example the photos while "this is that song" plays.</p>
    <div class="list">${p.inserts.map((x, i) => `<div class="item ${x.off ? 'off' : ''}"><a href="#" data-isel="${x.id}" class="grow">${i + 1}. ${esc(x.name || 'Insert')}</a>
      <span class="small muted">${(x.items || []).length} item${(x.items || []).length === 1 ? '' : 's'}${x.song ? ' · ' + esc(base(x.song).replace(/\.[^.]+$/, '')) : ''}</span>
      <button class="ghost tiny" data-imove="${i}" ${i ? '' : 'disabled'} title="Play earlier">↑</button></div>`).join('') || '<p class="small muted">None yet.</p>'}</div>
    <button class="ghost tiny" id="i-new" style="margin-top:6px" ${working ? 'disabled' : ''}>New insert</button>
    ${sel ? `<hr><label class="block">Name<input id="i-name" value="${esc(sel.name || '')}"></label>
      <label class="block" style="margin-top:6px">Kind<select id="i-kind"><option value="slides" ${sel.kind !== 'card' ? 'selected' : ''}>Pictures over a song</option><option value="card" ${sel.kind === 'card' ? 'selected' : ''}>One picture with words</option></select></label>
      ${sel.kind === 'card' ? `<label class="block" style="margin-top:6px">Words<input id="i-text" value="${esc(sel.text || '')}" placeholder="e.g. In loving memory of ..."></label>
        <label class="block">Under it<input id="i-sub" value="${esc(sel.sub || '')}" placeholder="e.g. dates"></label>
        <label class="block">Seconds on screen<input id="i-hold" type="number" min="3" step="1" value="${+sel.hold || 7}"></label>` : ''}
      ${sel.instruction ? `<p class="small muted" style="margin:6px 0 0">Claude picked these for: ${esc(sel.instruction)}. Notes on this part let it pick again.</p>` : ''}
      <label style="margin-top:6px"><input type="checkbox" id="i-on" ${sel.off ? '' : 'checked'}> Use it in the video</label>
      <div class="row" style="margin-top:8px;align-items:center"><span class="small">Photos and clips from</span>
        <select id="i-src"><option value="folder" ${sel.source !== 'library' ? 'selected' : ''}>a folder</option><option value="library" ${sel.source === 'library' ? 'selected' : ''}>my footage library (search)</option></select></div>
      <div class="row" id="i-folderrow" style="margin-top:6px;${sel.source === 'library' ? 'display:none' : ''}"><input id="i-folder" style="flex:1" placeholder="Folder with the photos or clips" value="${esc(sel.folder || '')}"><button class="ghost tiny" id="i-browse">Browse</button></div>
      <div class="row" id="i-queryrow" style="margin-top:6px;${sel.source === 'library' ? '' : 'display:none'}"><input id="i-query" style="flex:1" placeholder="e.g. beach, or 2019 birthday" value="${esc(sel.query || '')}"></div>
      <button class="ghost" id="i-load" style="margin-top:6px">Load</button>
      <div class="thumbs small" id="i-thumbs" style="margin-top:8px;max-height:200px;overflow:auto"></div>
      <div class="grid2" style="margin-top:8px">
        <label class="block">Song<select id="i-song"><option value="">No song (clips keep their sound)</option>${p.music.map(m => `<option value="${esc(m.src)}" ${sel.song === m.src ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
        <label class="block">Start the song at (seconds)<input id="i-in" type="number" min="0" step="1" value="${+sel.songIn || 0}"></label></div>
      <label style="margin-top:6px"><input type="checkbox" id="i-fit" ${sel.fit !== false ? 'checked' : ''}> Spread them over the rest of the song</label>
      <label class="block" id="i-perrow" style="${sel.fit !== false ? 'display:none' : ''}">Seconds each<input id="i-per" type="number" min="1" step="0.5" value="${+sel.per || 3}"></label>
      <div class="row" style="margin-top:8px"><span class="small muted" style="flex:1">Photos get a slow push-in. Click one to drop it.</span><button class="ghost tiny" id="i-del">Delete insert</button></div>` : ''}`;
  $$('[data-isel]', box).forEach(a => { a.onclick = e => { e.preventDefault(); S.insSel = a.dataset.isel; render(); }; });
  $$('[data-imove]', box).forEach(b => { b.onclick = () => { const i = +b.dataset.imove; [p.inserts[i - 1], p.inserts[i]] = [p.inserts[i], p.inserts[i - 1]]; changed(); render(); }; });
  $('#i-new', box).onclick = () => { const x = { id: uid(), name: 'Insert ' + (p.inserts.length + 1), source: 'folder', folder: '', query: '', items: [], song: '', songIn: 0, fit: true, per: 3 }; p.inserts.push(x); S.insSel = x.id; changed(); render(); };
  if (!sel) return;
  const showItems = () => {
    const it = sel.items || [];
    $('#i-thumbs', box).innerHTML = it.length ? `<div class="small muted" style="width:100%;margin-bottom:4px">${it.length} item${it.length === 1 ? '' : 's'}, in this order</div>` +
      it.slice(0, 200).map(x => (typeof x === 'string' ? x : x.path)).map((f, i) => /\.(jpe?g|png|webp|bmp|tiff?|gif)$/i.test(f) ? `<img src="${api.fileUrl(f)}" data-idrop="${i}" style="width:72px;height:48px;object-fit:cover;border-radius:4px;margin:2px;cursor:pointer" title="${esc(base(f))} (click to drop)">` : `<span class="pill" data-idrop="${i}" title="${esc(f)} (click to drop)">${esc(base(f))}</span>`).join('') : '<span class="muted">Nothing loaded yet.</span>';
    $$('[data-idrop]', box).forEach(im => { im.onclick = () => { sel.items.splice(+im.dataset.idrop, 1); changed(); showItems(); }; });
  };
  showItems();
  $('#i-name', box).onchange = e => { sel.name = e.target.value.trim(); changed(); render(); };
  $('#i-kind', box).onchange = e => { sel.kind = e.target.value; changed(); render(); };
  if ($('#i-text', box)) { $('#i-text', box).onchange = e => { sel.text = e.target.value; changed(); }; $('#i-sub', box).onchange = e => { sel.sub = e.target.value; changed(); }; $('#i-hold', box).onchange = e => { sel.hold = Math.max(3, +e.target.value || 7); changed(); }; }
  $('#i-on', box).onchange = e => { sel.off = !e.target.checked; changed(); render(); };
  $('#i-src', box).onchange = e => { sel.source = e.target.value; changed(); $('#i-folderrow', box).style.display = e.target.value === 'library' ? 'none' : ''; $('#i-queryrow', box).style.display = e.target.value === 'library' ? '' : 'none'; };
  $('#i-browse', box).onclick = async () => { const d = await call('dialog:folder', 'Folder with the photos or clips', sel.folder || undefined); if (d) { $('#i-folder', box).value = d; sel.folder = d; changed(); } };
  $('#i-load', box).onclick = async () => {
    await flushSave();
    try {
      adopt(await call('inserts:items', S.dir, sel.id, { source: $('#i-src', box).value, folder: $('#i-folder', box).value.trim().replace(/^"|"$/g, ''), query: $('#i-query', box).value.trim() }));
      const n = ((S.project.inserts || []).find(x => x.id === sel.id) || {}).items || [];
      toast(`${n.length} loaded`); render();
    } catch (e) { toast(cleanErr(e), true); }
  };
  $('#i-song', box).onchange = e => { sel.song = e.target.value; changed(); };
  $('#i-in', box).onchange = e => { sel.songIn = Math.max(0, +e.target.value || 0); changed(); };
  $('#i-fit', box).onchange = e => { sel.fit = e.target.checked; $('#i-perrow', box).style.display = e.target.checked ? 'none' : ''; changed(); };
  $('#i-per', box).onchange = e => { sel.per = Math.max(1, +e.target.value || 3); changed(); };
  $('#i-del', box).onclick = () => { p.inserts = p.inserts.filter(x => x !== sel); S.insSel = null; changed(); render(); };
}


// ---------- 6. render ----------
VIEWS.render = async el => {
  const p = S.project;
  const [profiles, exportsList] = await Promise.all([call('render:profiles'), call('render:exports', S.dir)]);
  const f = p.fundraiser;
  const card = f.enabled && f.url ? Math.max(3, +f.duration || 8) : 0;
  el.innerHTML = head('Render', 'The full-quality video, with the same cut, color and music as the preview.') + `
  <div class="cols"><div>
    <div class="card"><label class="block" style="max-width:420px">Format<select data-p="render.profile">${profiles.map(n => `<option>${esc(n)}</option>`).join('')}</select></label>
      <p class="small muted">Length ${clock(p.previewLayout && Math.abs(p.previewLayout.talk - editLength(p)) < 0.05 ? p.previewLayout.total : editLength(p) + card)}${(p.inserts || []).some(x => !x.off) || card ? ` including ${[(p.inserts || []).some(x => !x.off) && 'inserts', card && 'the end card'].filter(Boolean).join(' and ')}` : ''}. Saved to the project's exports folder. Vertical crops the center of the frame.</p>
      <button id="rd-go" ${!p.segments.length || busyKind('render') ? 'disabled' : ''}>${busyKind('render') ? 'Rendering…' : 'Render final video'}</button>
      ${busyKind('render') ? progressBar('render') : ''}</div>
    <div class="card"><h3>Exports</h3><div class="list">${exportsList.length ? exportsList.map(x => `<div class="item"><span class="grow">${esc(x.name)}<div class="small muted">${new Date(x.mtime).toLocaleString()}</div></span><button class="ghost tiny" data-play="${esc(x.path)}">Play</button><button class="ghost tiny" data-show="${esc(x.path)}">Show in folder</button></div>`).join('') : '<p class="muted small">Nothing rendered yet.</p>'}</div></div>
  </div><div>
    <div class="card"><h3>Fundraiser end card</h3>
      <label><input type="checkbox" data-p="fundraiser.enabled"> Add an end card with a link and QR code</label>
      <label class="block" style="margin-top:8px">Title<input data-p="fundraiser.title"></label>
      <label class="block">Link<input data-p="fundraiser.url" placeholder="https://..."></label>
      <label class="block">Line under the title<input data-p="fundraiser.note"></label>
      <div class="grid2"><label class="block">Seconds<input type="number" min="3" max="30" data-p="fundraiser.duration"></label><label style="margin-top:18px"><input type="checkbox" data-p="fundraiser.showQr"> QR code</label></div>
      <p class="small muted">Shows in the preview too, so you can check it on the Layer 1 page.</p></div>
  </div></div>${nextBtn('archive', 'Archive')}`;
  bind(el, inp => { if (inp.dataset.p.startsWith('fundraiser') || inp.dataset.p === 'render.profile') { /* preview needs a rebuild */ S.gradeChanged = true; } });
  $$('[data-show]', el).forEach(b => { b.onclick = () => call('shell:show', b.dataset.show); });
  $$('[data-play]', el).forEach(b => { b.onclick = () => call('shell:open', b.dataset.play); });
  $('#rd-go', el).onclick = async () => {
    const run = runJob('render:start', [S.dir]); setTimeout(() => S.stage === 'render' && render(), 200);
    try { const r = await run; toast(`Rendered ${base(r.file)}`); call('shell:show', r.file); } catch { /* toast shown */ }
    if (S.stage === 'render') render();
  };
};

// ---------- 7. archive ----------
VIEWS.archive = async el => {
  const p = S.project;
  let plan = null, err = null;
  try { plan = await api.invoke('archive:plan', S.dir); } catch (e) { err = cleanErr(e); }
  const cache = await call('archive:cacheSize', S.dir);
  const a = p.archived;
  el.innerHTML = head('Archive', 'When the video is out, put everything on the archive drive. Copies only, each one checked. Nothing is deleted.') + `
  ${a ? `<div class="card" style="border-color:#2c4a3c"><h3 class="ok">Archived ${new Date(a.at).toLocaleString()}</h3><p class="small">${a.copied} files copied and checked, ${a.already} already there${a.conflicts.length ? `, <span class="warn">${a.conflicts.length} left alone because a different file was already there (see archive-log.txt)</span>` : ''}${a.failed.length ? `, <span class="bad">${a.failed.length} failed the check</span>` : ''}.</p></div>` : ''}
  ${err ? `<div class="card"><p class="bad">${esc(err)}</p><button class="ghost" data-go="setup">Setup</button></div>` : `
  <div class="card"><h3>What happens</h3>
    <table class="setup"><tr><th>What</th><th>Goes to</th></tr>
      <tr><td>Footage<div class="small muted">${esc(plan.footageFolder || 'no footage folder')}</div></td><td>${plan.footageOnArchive ? 'Already on the archive drive, nothing to copy' : esc(plan.footageDest || '—')}</td></tr>
      <tr><td>Project<div class="small muted">script, music, thumbnails, exports, notes</div></td><td>${esc(plan.projectDest)}</td></tr></table>
    <p class="small" style="margin-top:10px">${plan.toCopy} files to copy (${gb(plan.bytes)}), ${plan.already} already there.${plan.conflicts.length ? ` <span class="warn">${plan.conflicts.length} names already hold a different file and will be left alone.</span>` : ''}</p>
    <button id="a-go" ${busyKind('archive') ? 'disabled' : ''}>${busyKind('archive') ? 'Archiving…' : plan.toCopy ? 'Archive now' : 'Check again and update the log'}</button>
    ${busyKind('archive') ? progressBar('archive') : ''}</div>`}
  <div class="card"><h3>Free up space</h3><p class="small muted">The preview and render cache (${gb(cache)}) is rebuilt from the footage whenever it's needed. Deleting it doesn't touch footage, music, exports or notes.</p>
    <button class="ghost" id="a-clear" ${cache ? '' : 'disabled'}>Delete the cache</button></div>`;
  if ($('#a-go', el)) $('#a-go', el).onclick = async () => {
    const run = runJob('archive:run', [S.dir]); setTimeout(() => S.stage === 'archive' && render(), 200);
    try { await run; await reloadProject(); toast('Archived and checked'); } catch { /* toast shown */ }
    if (S.stage === 'archive') render();
  };
  $('#a-clear', el).onclick = async () => {
    if (!await confirmBox('Delete the cache?', `This frees ${gb(cache)}. The preview gets rebuilt next time you review.`, 'Delete cache')) return;
    await call('archive:clearCache', S.dir); toast('Cache deleted'); render();
  };
};

// ---------- start ----------
(async () => { S.settings = await call('settings:get'); render(); })();
window.addEventListener('beforeunload', () => { flushSave(); });
