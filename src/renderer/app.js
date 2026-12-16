/* Iapyx Create UI. Plain JS, no build step. State lives in S; project files on disk
   are the source of truth (project.json, *.md), so Claude Code or you can edit them
   outside the app and hit Reload. */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const call = (ch, ...a) => api.invoke(ch, ...a).catch(e => { toast(cleanErr(e), true); throw e; });
const cleanErr = e => String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const uid = () => Math.random().toString(36).slice(2, 10);
const fmt = t => { t = Math.max(0, +t || 0); const m = Math.floor(t / 60), s = (t % 60); return `${m}:${s.toFixed(1).padStart(4, '0')}`; };
const clock = t => { t = Math.floor(+t || 0); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const base = p => String(p || '').split(/[\\/]/).pop();
const rel = p => (S.dir && p && p.toLowerCase().startsWith(S.dir.toLowerCase()) ? p.slice(S.dir.length + 1) : p);
const abs = p => (!p ? p : /^([a-zA-Z]:[\\/]|\/)/.test(p) ? p : S.dir + (api.platform === 'win32' ? '\\' : '/') + p);

const S = {
  dir: null, project: null, library: [], docs: {}, settings: null, status: null, profiles: {},
  stage: 'home', sel: null, preview: null, jobs: {}, assistant: { msgs: [], busy: false }, transcripts: new Set()
};

const STAGES = [
  ['title', 'Title & thumbnail'], ['script', 'Script'], ['music', 'Music'], ['shoot', 'Shot list & footage'],
  ['voice', 'Voiceover'], ['aifootage', 'AI footage'], ['edit', 'Edit'], ['premiere', 'Premiere & feedback'],
  ['render', 'Render & publish'], ['wrap', 'Wrap-up']
];

function toast(msg, bad) {
  const t = $('#toast'); t.textContent = msg; t.className = bad ? 'bad' : ''; t.style.display = 'block';
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.style.display = 'none'; }, bad ? 8000 : 3500);
}

// ---------- saving ----------
let saveT = null;
function saveProject(now) {
  clearTimeout(saveT);
  const go = () => S.dir && call('project:save', S.dir, S.project);
  if (now) return go(); saveT = setTimeout(go, 400);
}
const docT = {};
function saveDoc(name, text) {
  S.docs[name] = text; clearTimeout(docT[name]);
  docT[name] = setTimeout(() => call('project:saveText', S.dir, name, text), 500);
}
async function reload() {
  const r = await call('project:open', S.dir);
  Object.assign(S, { project: r.project, library: r.library, docs: r.docs });
  S.transcripts = new Set(await call('project:transcripts', S.dir));
  render();
}

// ---------- jobs ----------
const jobWaiters = {};
api.onJob(d => {
  const j = S.jobs[d.id] = { ...(S.jobs[d.id] || {}), ...d };
  if (d.token && jobWaiters[d.id]?.onToken) jobWaiters[d.id].onToken(d.token);
  if (d.event && jobWaiters[d.id]?.onEvent) jobWaiters[d.id].onEvent(d.event);
  if (d.log && jobWaiters[d.id]?.onLog) jobWaiters[d.id].onLog(d.log);
  if (!d.done && jobWaiters[d.id]?.onProgress) jobWaiters[d.id].onProgress(j);
  if (d.done) {
    const w = jobWaiters[d.id]; delete jobWaiters[d.id]; delete S.jobs[d.id];
    if (w) d.error ? w.reject(new Error(d.error)) : w.resolve(d.result);
  }
  renderJobs();
});
// Start a job and wait for it. hooks: onToken, onEvent, onProgress, onLog
async function runJob(ch, args, hooks = {}) {
  const id = await call(ch, ...args);
  return new Promise((resolve, reject) => { jobWaiters[id] = { resolve, reject, ...hooks }; }).then(r => r, e => { toast(e.message, true); throw e; });
}
function renderJobs() {
  const list = Object.values(S.jobs).filter(j => !j.done);
  $('#jobs').innerHTML = list.map(j => `${esc(j.stage || j.kind)}${j.pct != null ? ' ' + Math.round(j.pct * 100) + '%' : ''} <a href="#" data-cancel="${j.id}">cancel</a>`).join(' · ');
}
document.addEventListener('click', e => { const c = e.target.closest('[data-cancel]'); if (c) { e.preventDefault(); api.invoke('job:cancel', c.dataset.cancel); } });

// ---------- AI writing helper ----------
function contextBlock() {
  const p = S.project;
  return `Video project: "${p.name}". Profile: ${p.profile}.
--- brief.md ---
${(S.docs['brief.md'] || '').slice(0, 4000)}
--- script.md ---
${(S.docs['script.md'] || '').slice(0, 12000)}`;
}
const SYSTEM = `You are the writing partner inside Iapyx Create, a video studio for a YouTube creator. Be direct, warm and specific. Match the creator's voice. Output only what was asked for, in plain Markdown, no preamble.`;
async function aiWrite(task, out, { context = true } = {}) {
  const box = typeof out === 'string' ? $(out) : out;
  if (box) box.textContent = '';
  const messages = [{ role: 'system', content: SYSTEM + (context ? `\n\nThe creator's project, for reference only (do not repeat or continue it):\n<project>\n${contextBlock()}\n</project>` : '') }, { role: 'user', content: task }];
  const r = await runJob('ai:write', [S.dir, messages], { onToken: t => { if (box) { box.textContent += t; box.scrollTop = 1e9; } } });
  const text = (r.text || '').trim();
  if (box) box.textContent = text;
  return text;
}

// ---------- layout ----------
function renderNav() {
  const nav = $('#stages');
  const tab = (k, icon, label) => `<button data-stage="${k}" class="${S.stage === k ? 'on' : ''}"><span class="n">${icon}</span>${label}</button>`;
  let h = tab('home', '◆', 'Projects') + tab('setup', '⚙', 'AI setup');
  if (S.dir) {
    h += `<div class="sep"></div><div class="small muted" style="padding:4px 10px 6px;font-family:var(--head)">${esc(S.project.name)}</div>`;
    h += STAGES.map(([k, l], i) => tab(k, i + 1, l)).join('');
  }
  nav.innerHTML = h;
}
$('#stages').addEventListener('click', e => { const b = e.target.closest('[data-stage]'); if (b) go(b.dataset.stage); });
$('#btn-setup').onclick = () => go('setup');
$('#btn-projects').onclick = () => go('home');
$('#btn-assistant').onclick = () => $('#body').classList.toggle('no-assistant');

function go(stage) { S.stage = stage; S.sel = null; $('#main').scrollTop = 0; render(); }

function render() {
  renderNav();
  $('#projname').textContent = S.project && S.dir ? S.project.name : '';
  const fn = (S.stage === 'home' || S.stage === 'setup' || S.dir) ? (VIEWS[S.stage] || VIEWS.home) : VIEWS.home;
  // Each render gets its own container, so a slow (async) view that finishes late
  // writes into a detached node instead of over the page you're on now.
  const n = S.renderN = (S.renderN || 0) + 1;
  const box = document.createElement('div');
  const main = $('#main'); const keep = main.scrollTop;
  main.replaceChildren(box); main.scrollTop = keep;
  Promise.resolve().then(() => fn(box)).catch(e => { if (n === S.renderN) { console.error(e); toast(e.message, true); } });
  renderAssistant();
}

// ---------- music player (bottom bar): keeps playing while you write ----------
const P = { list: [], i: 0 };
function renderPlayer() {
  const el = $('#player');
  if (!el.dataset.ready) {
    el.innerHTML = `<button class="ghost tiny" id="pl-prev">⏮</button><audio id="pl-audio" controls></audio><button class="ghost tiny" id="pl-next">⏭</button>
      <label><input type="checkbox" id="pl-loop" checked> loop playlist</label><span class="np" id="pl-np">Playlist is empty. Generate music in stage 3.</span>`;
    el.dataset.ready = 1;
    $('#pl-audio').addEventListener('ended', () => { if (P.i < P.list.length - 1 || $('#pl-loop').checked) playAt((P.i + 1) % P.list.length); });
    $('#pl-prev').onclick = () => playAt((P.i - 1 + P.list.length) % P.list.length);
    $('#pl-next').onclick = () => playAt((P.i + 1) % P.list.length);
  }
}
function setPlaylist(tracks) { P.list = tracks; const np = $('#pl-np'); if (np && !$('#pl-audio').src) np.textContent = tracks.length ? `${tracks.length} track${tracks.length > 1 ? 's' : ''} in the playlist. Press ▶ to play.` : 'Playlist is empty. Generate music in stage 3.'; }
function playAt(i, src) {
  if (src) { const k = P.list.findIndex(t => abs(t.src) === abs(src)); if (k >= 0) i = k; else { P.list.push({ src }); i = P.list.length - 1; } }
  const t = P.list[i]; if (!t) return;
  P.i = i; const a = $('#pl-audio'); a.src = api.fileUrl(abs(t.src)); a.play();
  $('#pl-np').textContent = `♪ ${t.title || base(t.src)}`;
}

// Play a file once in the bottom bar without adding it to the playlist (e.g. a reference song).
function playFile(file) { const a = $('#pl-audio'); a.src = api.fileUrl(file); a.play(); $('#pl-np').textContent = `♪ ${base(file)} (reference)`; }

// ---------- assistant pane ----------
function renderAssistant() {
  const el = $('#assistant');
  const backend = S.settings?.ai?.write?.backend === 'claude-code' ? 'claude' : 'local';
  const mode = S.assistant.mode || (backend === 'claude' ? 'claude' : 'local');
  S.assistant.mode = mode;
  if (!el.dataset.ready) {
    el.innerHTML = `<div class="ahead"><h3 style="margin:0">Assistant</h3><span class="spacer" style="flex:1"></span>
      <select id="as-mode"><option value="local">Local model</option><option value="claude">Claude Code (subscription)</option></select></div>
      <div class="msgs" id="as-msgs"></div>
      <div class="ain"><textarea id="as-in" rows="3" placeholder="Ask anything about this video. Ctrl+Enter to send."></textarea>
      <div class="row" style="margin-top:6px"><span class="small muted" id="as-hint"></span><span style="flex:1"></span><button class="ghost tiny" id="as-clear">Clear</button><button id="as-send">Send</button></div></div>`;
    el.dataset.ready = 1;
    $('#as-mode').onchange = e => { S.assistant.mode = e.target.value; renderAssistant(); };
    $('#as-send').onclick = sendAssistant;
    $('#as-clear').onclick = () => { if (S.assistant.busy) return toast('Wait for the answer, or cancel it in the bar at the bottom first', true); S.assistant.msgs = []; S.assistant.fresh = true; drawMsgs(); };
    $('#as-in').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sendAssistant(); });
  }
  $('#as-mode').value = mode;
  $('#as-hint').textContent = !S.dir ? 'Open a project first.' : mode === 'claude'
    ? 'Claude Code can read and edit this project (timeline, script). Uses your Claude login.'
    : `Runs on your PC with ${S.settings?.ai?.write?.model || 'Ollama'}. Sees the brief and script.`;
  drawMsgs();
}
function drawMsgs() {
  $('#as-msgs').innerHTML = S.assistant.msgs.map((m, i) => `<div class="msg ${m.role === 'user' ? 'me' : m.role === 'tool' ? 'tool' : ''}">${esc(m.content)}${m.role === 'assistant' && m.content && !S.assistant.busy ? `<div class="row" style="margin-top:6px"><button class="ghost tiny" data-ins="${i}">Append to script</button><button class="ghost tiny" data-copy="${i}">Copy</button></div>` : ''}</div>`).join('');
  $('#as-msgs').scrollTop = 1e9;
}
$('#assistant').addEventListener('click', e => {
  const a = e.target.closest('[data-ins]'), c = e.target.closest('[data-copy]');
  if (a) { saveDoc('script.md', (S.docs['script.md'] || '') + '\n\n' + S.assistant.msgs[+a.dataset.ins].content); toast('Added to script.md'); if (S.stage === 'script') render(); }
  if (c) { navigator.clipboard.writeText(S.assistant.msgs[+c.dataset.copy].content); toast('Copied'); }
});
async function sendAssistant() {
  const text = $('#as-in').value.trim(); if (!text || !S.dir || S.assistant.busy) return;
  $('#as-in').value = ''; S.assistant.busy = true;
  S.assistant.msgs.push({ role: 'user', content: text });
  const reply = { role: 'assistant', content: '' }; S.assistant.msgs.push(reply); drawMsgs();
  try {
    if (S.assistant.mode === 'claude') {
      const prompt = `${text}\n\n(Context: you're inside an Iapyx Create project folder. Read CLAUDE.md for how project.json works. Current stage in the app: ${S.stage}.)`;
      const r = await runJob('claude:ask', [S.dir, prompt], {
        onEvent: ev => {
          if (ev.type === 'text') reply.content += (reply.content ? '\n' : '') + ev.text;
          if (ev.type === 'tool') S.assistant.msgs.splice(S.assistant.msgs.indexOf(reply), 0, { role: 'tool', content: `↳ ${ev.name} ${ev.input?.file_path ? base(ev.input.file_path) : ''}` });
          drawMsgs();
        }
      });
      if (r.text && !reply.content) reply.content = r.text;
      await reload(); // Claude may have edited project files
    } else {
      const history = S.assistant.msgs.filter(m => m !== reply && m.role !== 'tool').map(m => ({ role: m.role, content: m.content }));
      const sys = SYSTEM + `\n\nYou are chatting with the creator. Reply to their latest message directly and conversationally. Below is their project for reference only: do not repeat, continue or rewrite it unless they ask.\n\n<project>\n${contextBlock()}\n</project>`;
      const r = await runJob('ai:write', [S.dir, [{ role: 'system', content: sys }, ...history]], {
        onToken: t => { if (reply.status) { reply.status = ''; reply.content = ''; } reply.content += t; drawMsgs(); },
        onProgress: j => { if (j.stage && (!reply.content || reply.status)) { reply.status = j.stage; reply.content = j.stage + (j.pct ? ` ${Math.round(j.pct * 100)}%` : '') + '…'; drawMsgs(); } }
      });
      reply.content = r.text || reply.content; reply.status = '';
    }
  } catch (e) { reply.content = '⚠ ' + e.message; }
  S.assistant.busy = false; drawMsgs();
}

// ---------- views ----------
const VIEWS = {};

VIEWS.home = async el => {
  const recents = await call('project:recents');
  el.innerHTML = `<div class="home">
    <div class="hero"><h1>Make the video. <span class="grad-text">Keep the story.</span></h1>
    <p class="muted">Iapyx Create walks one video from title to upload: music, script, voiceover, footage, AI shots, edit, premiere, render and wrap-up. Your footage stays where it is; nothing is ever deleted.</p>
    <div class="row"><button id="h-new">+ Create new project</button><button class="ghost" id="h-open">Open project folder</button></div></div>
    ${!S.settings?.setupDone ? `<div class="card"><h3>First time here?</h3><p class="muted">Set up your local AI models first. It takes a few minutes and picks models for your GPU.</p><button id="h-setup">Open AI setup</button></div>` : ''}
    <div class="card"><h3>Recent projects</h3><div class="list">${recents.length ? recents.map(r => `<div class="item"><span class="grow">${esc(base(r))}<div class="small muted">${esc(r)}</div></span><button class="ghost tiny" data-open="${esc(r)}">Open</button></div>`).join('') : '<p class="muted">None yet.</p>'}</div></div></div>`;
  $('#h-new').onclick = newProject;
  $('#h-open').onclick = async () => { const d = await call('dialog:folder', 'Open a project folder'); if (d) openProject(d); };
  if ($('#h-setup')) $('#h-setup').onclick = () => go('setup');
  $$('[data-open]').forEach(b => { b.onclick = () => openProject(b.dataset.open); });
};

async function newProject() {
  const name = await ask('Name this video', 'e.g. For Dad'); if (!name) return;
  const parent = await call('dialog:folder', 'Where should the project folder go? (e.g. your SSD videos folder)', S.settings.projectsRoot || undefined); if (!parent) return;
  call('settings:set', { projectsRoot: parent });
  const dir = parent.replace(/[\\/]$/, '') + (api.platform === 'win32' ? '\\' : '/') + name.replace(/[<>:"/\\|?*]+/g, '').trim();
  const r = await call('project:create', dir, name);
  Object.assign(S, { dir, project: r.project, library: r.library, docs: r.docs, stage: 'title' });
  render(); setPlaylist(S.project.playlist || []);
}
async function openProject(dir) {
  const r = await call('project:open', dir);
  const same = S.dir === dir && S.stage !== 'home';
  Object.assign(S, { dir, project: r.project, library: r.library, docs: r.docs, stage: same ? S.stage : 'title' });
  S.transcripts = new Set(await call('project:transcripts', dir));
  S.assistant.msgs = [];
  setPlaylist(S.project.playlist || []);
  render();
}

// Simple bound inputs: data-p="fundraiser.title" binds to S.project path.
function bind(el, after) {
  $$('[data-p]', el).forEach(inp => {
    const path = inp.dataset.p.split('.');
    const get = () => path.reduce((o, k) => (o == null ? o : o[k]), S.project);
    const v = get();
    if (inp.type === 'checkbox') inp.checked = !!v; else inp.value = v ?? '';
    inp.addEventListener(inp.tagName === 'SELECT' || inp.type === 'checkbox' ? 'change' : 'input', () => {
      let o = S.project; for (const k of path.slice(0, -1)) o = o[k] = o[k] || {};
      o[path.at(-1)] = inp.type === 'checkbox' ? inp.checked : inp.type === 'number' ? +inp.value : inp.value;
      saveProject(); if (after) after(inp);
    });
  });
}
function docEditor(name, rows = 18) { return `<textarea class="doc" data-doc="${name}" rows="${rows}" spellcheck="true">${esc(S.docs[name] || '')}</textarea>`; }
function bindDocs(el) { $$('[data-doc]', el).forEach(t => t.addEventListener('input', () => saveDoc(t.dataset.doc, t.value))); }

// Tab in an empty box with a suggested example fills in that example.
document.addEventListener('keydown', ev => {
  const t = ev.target;
  if (ev.key !== 'Tab' || ev.shiftKey || !t.matches || !t.matches('[data-suggest]') || t.value) return;
  ev.preventDefault();
  t.value = t.placeholder.replace(/^e\.g\.\s*/, '');
  t.dispatchEvent(new Event('input', { bubbles: true }));
  t.dispatchEvent(new Event('change', { bubbles: true }));
});
