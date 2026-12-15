/* Stages 6-10: AI footage, edit, premiere & feedback, render & publish, wrap-up. Then boot. */

const itemDur = it => (it.type === 'clip' ? Math.max(0.1, (+it.out || 0) - (+it.in || 0)) : Math.max(0.5, +it.duration || 5));
function seqItems() {
  const items = [...S.project.timeline.video];
  const f = S.project.fundraiser || {};
  if (f.enabled && f.url && (f.placement || 'end') === 'end') items.push({ id: 'fundraiser', type: 'fundraiser', duration: +f.duration || 8 });
  return items;
}
const totalDur = () => seqItems().reduce((a, it) => a + itemDur(it), 0);
const libById = id => S.library.find(c => c.id === id);
const libByPath = p => S.library.find(c => c.path.toLowerCase() === String(abs(p)).toLowerCase());

// ---------- 6. AI footage ----------
VIEWS.aifootage = async el => {
  const p = S.project; p.scenes = p.scenes || [];
  const gen = (await call('project:assets', S.dir, 'generated')).filter(g => g.kind === 'video' || g.kind === 'image');
  el.innerHTML = head('AI footage', 'Generate b-roll and scenes from your script and voiceover. Results land in the project and can go straight on the timeline.') + `
  <div class="cols"><div>
    <div class="card"><div class="row"><button class="ghost" id="a-suggest">Suggest scenes from the script</button>${backendNote('write')}<span style="flex:1"></span><button class="ghost" id="a-add">Add scene</button></div></div>
    ${p.scenes.map((sc, i) => `<div class="card"><div class="row top"><span class="pill">${i + 1}</span><div style="flex:1">
      <textarea rows="3" data-sc="${i}" data-k="prompt" placeholder="Subject, action, camera move, light, mood">${esc(sc.prompt)}</textarea>
      <div class="row" style="margin-top:6px"><label>Seconds <input type="number" min="1" max="10" style="width:60px" data-sc="${i}" data-k="seconds" value="${sc.seconds || 5}"></label>
      <label>Start image <button class="ghost tiny" data-scimg="${i}">${sc.image ? esc(base(sc.image)) : 'none (text to video)'}</button></label>${sc.image ? `<button class="ghost tiny" data-scclear="${i}">clear</button>` : ''}
      <span style="flex:1"></span><button class="ghost tiny" data-scdel="${i}">Remove</button><button data-scgen="${i}">Generate</button></div></div></div></div>`).join('')}
    <p class="small muted">${backendNote('video')} Local video is slow: a 5 second Wan 2.2 clip takes a few minutes on an RTX 5090. Queue several and keep editing; jobs run in the background.</p>
  </div><div><div class="card"><h3>Generated</h3><div class="thumbs">${gen.map(g => `<div class="thumb" data-gprev="${esc(g.path)}">${g.kind === 'video' ? `<video src="${api.fileUrl(g.path)}" muted loop class="hoverplay"></video>` : `<img src="${api.fileUrl(g.path)}">`}<div class="cap">${esc(g.name)}</div></div>`).join('') || '<p class="muted">Nothing yet.</p>'}</div>
  <p class="small muted" style="margin-top:8px">Click a result to add it to the end of the timeline.</p></div></div></div>`;
  $$('[data-sc]', el).forEach(i => { i.oninput = () => { p.scenes[+i.dataset.sc][i.dataset.k] = i.type === 'number' ? +i.value : i.value; saveProject(); }; });
  $('#a-add').onclick = () => { p.scenes.push({ id: uid(), prompt: '', seconds: 5 }); saveProject(); render(); };
  $$('[data-scdel]', el).forEach(b => { b.onclick = () => { p.scenes.splice(+b.dataset.scdel, 1); saveProject(); render(); }; });
  $$('[data-scclear]', el).forEach(b => { b.onclick = () => { delete p.scenes[+b.dataset.scclear].image; saveProject(); render(); }; });
  $$('[data-scimg]', el).forEach(b => { b.onclick = async () => { const f = await call('dialog:files', 'Start image (photo to animate)', ['image']); if (f[0]) { p.scenes[+b.dataset.scimg].image = f[0]; saveProject(); render(); } }; });
  $$('[data-scgen]', el).forEach(b => { b.onclick = () => {
    const sc = p.scenes[+b.dataset.scgen]; if (!sc.prompt) return toast('Write a prompt first', true);
    runJob('ai:generate', [S.dir, 'video', { prompt: sc.prompt, seconds: sc.seconds || 5, aspect: aspectOf(), imageFile: sc.image ? abs(sc.image) : undefined, name: 'scene' + (+b.dataset.scgen + 1) }]).then(() => S.stage === 'aifootage' && render());
    toast('Queued scene ' + (+b.dataset.scgen + 1));
  }; });
  $('#a-suggest').onclick = async () => {
    const t = await aiWrite('Suggest 6 AI-generated b-roll shots for this video, matching the script. One per line, each a complete video-generation prompt (subject, action, camera move, lighting, mood, style). Output only the 6 lines.', null);
    t.split('\n').map(l => l.replace(/^[-*\d.)\s]+/, '').trim()).filter(l => l.length > 12).slice(0, 8).forEach(prompt => p.scenes.push({ id: uid(), prompt, seconds: 5 }));
    saveProject(); render();
  };
  $$('[data-gprev]', el).forEach(t => { t.onclick = async () => {
    const f = t.dataset.gprev;
    if (/\.(png|jpe?g|webp)$/i.test(f)) p.timeline.video.push({ id: uid(), type: 'image', src: rel(f), duration: 5, motion: 'zoom-in', fit: 'blur' });
    else { const info = await call('media:probe', f); p.timeline.video.push({ id: uid(), type: 'clip', src: rel(f), in: 0, out: +info.duration.toFixed(2), fit: 'blur', volume: 0 }); }
    saveProject(); toast('Added to the end of the timeline');
  }; });
};

// ---------- 7. Edit ----------
VIEWS.edit = el => {
  const p = S.project;
  const tl = p.timeline;
  const total = totalDur();
  const items = seqItems();
  const sel = S.sel;
  const selItem = sel && sel.lane === 'video' ? tl.video.find(v => v.id === sel.id) : sel ? (tl[sel.lane] || []).find(v => v.id === sel.id) : null;
  const pv = S.preview; // { id } of library item
  const pvItem = pv && libById(pv.id);
  const filter = S.libFilter || { q: '', kind: 'all', stars: 0 };
  const lib = S.library.filter(c => (filter.kind === 'all' || c.kind === filter.kind) && (c.rating || 0) >= filter.stars && (!filter.q || (c.path + ' ' + (c.note || '')).toLowerCase().includes(filter.q.toLowerCase())));
  let t = 0;
  el.innerHTML = head('Edit', `Pick footage, mark in and out with <span class="kbd">I</span> <span class="kbd">O</span>, press <span class="kbd">A</span> to add. Total ${clock(total)}.`) + `
  <div class="grid2">
    <div class="card">${pvItem ? previewHtml(pvItem) : '<p class="muted">Click a clip or photo in the library below to preview it.</p>'}</div>
    <div class="card">${selItem ? propsHtml(sel.lane, selItem) : `<h3>Timeline</h3><p class="muted">Select a block below to edit it.</p>
      <div class="row"><button class="ghost" data-addv="title">+ Title card</button><button class="ghost" data-addo="text">+ Text</button><button class="ghost" data-addo="lowerthird">+ Lower third</button><button class="ghost" data-addo="subscribe">+ Subscribe</button><button class="ghost" data-addo="image">+ Popup image</button></div>
      <p class="small muted" style="margin-top:10px">Or ask the assistant (Claude Code mode) things like "build a rough cut from the transcripts following the script" or "add a lower third with my name when I first appear".</p>`}</div>
  </div>
  <div class="card"><div class="row"><h3 style="margin:0">Timeline</h3><span class="muted small">${items.length} parts · ${clock(total)}</span><span style="flex:1"></span><button class="ghost tiny" id="e-reload">Reload from disk</button></div>
    <div class="tl">${items.map(it => { const w = (itemDur(it) / (total || 1)) * 100; const lb = libByPath(it.src); const h = `<div class="blk ${it.type} ${sel && sel.id === it.id ? 'sel' : ''}" style="width:${w}%" data-sel="video:${it.id}" title="${esc(clock(t))} ${esc(it.label || it.text || base(it.src) || it.type)}">${lb && lb.thumb ? `<img src="${api.fileUrl(lb.thumb)}">` : ''}<span>${esc(it.label || it.text || base(it.src) || it.type)}</span></div>`; t += itemDur(it); return h; }).join('') || '<div class="muted small" style="padding:16px">Empty. Add clips from the library.</div>'}</div>
    <div class="lanes">${lane('overlays', 'overlays', 'ov', o => o.text || o.type, total)}${lane('music', 'music', 'music', m => base(m.src), total)}${lane('voice', 'voice', 'voice', v => base(v.src), total)}</div></div>
  <div class="card"><div class="row"><h3 style="margin:0">Library</h3><span class="muted small">${S.library.length} files</span><span style="flex:1"></span>
    <input id="l-q" placeholder="Search" value="${esc(filter.q)}"><select id="l-kind">${['all', 'video', 'image', 'audio'].map(k => `<option ${filter.kind === k ? 'selected' : ''}>${k}</option>`).join('')}</select>
    <select id="l-stars">${[0, 1, 2, 3].map(n => `<option value="${n}" ${filter.stars === n ? 'selected' : ''}>${n ? '★'.repeat(n) + '+' : 'any rating'}</option>`).join('')}</select>
    <button class="ghost" id="l-scan">Rescan</button></div>
    <div class="thumbs" style="margin-top:10px">${lib.slice(0, 400).map(c => `<div class="thumb ${pv && pv.id === c.id ? 'sel' : ''}" data-pv="${c.id}">${c.thumb ? `<img src="${api.fileUrl(c.thumb)}" loading="lazy">` : `<div style="aspect-ratio:16/9;display:grid;place-items:center" class="muted">${c.kind}</div>`}
      <span class="badge">${c.kind === 'image' ? 'photo' : clock(c.duration)}</span>${c.rating ? `<span class="stars">${'★'.repeat(c.rating)}</span>` : ''}${S.transcripts.has(c.id) ? '<span class="badge" style="top:auto;bottom:28px">txt</span>' : ''}<div class="cap">${esc(c.folder !== '.' ? c.folder + '/' : '')}${esc(c.name)}</div></div>`).join('') || '<p class="muted">No footage yet. Link shoot folders in stage 4.</p>'}</div></div>`;

  // library
  const setF = () => { S.libFilter = { q: $('#l-q').value, kind: $('#l-kind').value, stars: +$('#l-stars').value }; render(); };
  $('#l-q').onchange = setF; $('#l-kind').onchange = setF; $('#l-stars').onchange = setF;
  $('#l-scan').onclick = async () => { S.library = await runJob('project:scan', [S.dir]); render(); };
  $('#e-reload').onclick = reload;
  $$('[data-pv]', el).forEach(d => { d.onclick = () => { S.preview = { id: d.dataset.pv, in: null, out: null }; render(); }; });
  $$('[data-sel]', el).forEach(d => { d.onclick = () => { const [lane, id] = d.dataset.sel.split(':'); S.sel = S.sel && S.sel.id === id ? null : { lane, id }; render(); }; });
  $$('[data-addv]', el).forEach(b => { b.onclick = () => { const it = { id: uid(), type: 'title', text: 'Title', sub: '', duration: 4, fadeIn: 0.5, fadeOut: 0.5 }; tl.video.push(it); S.sel = { lane: 'video', id: it.id }; saveProject(); render(); }; });
  $$('[data-addo]', el).forEach(b => { b.onclick = async () => {
    const type = b.dataset.addo; const o = { id: uid(), type, start: 0, end: 4 };
    if (type === 'text') Object.assign(o, { text: 'Text', position: 'center', size: 0.07 });
    if (type === 'lowerthird') Object.assign(o, { text: 'Name', sub: 'Who they are' });
    if (type === 'subscribe') Object.assign(o, { start: Math.max(0, Math.min(30, total - 6)), end: Math.max(4, Math.min(35, total)) });
    if (type === 'image') { const f = await call('dialog:files', 'Popup image', ['image']); if (!f[0]) return; const [c] = await call('project:importAssets', S.dir, 'images', f); Object.assign(o, { src: rel(c), position: 'top-right', size: 0.3 }); }
    tl.overlays.push(o); S.sel = { lane: 'overlays', id: o.id }; saveProject(); render();
  }; });

  if (pvItem) wirePreview(el, pvItem);
  if (selItem) wireProps(el, sel.lane, selItem);
};

function lane(key, label, cls, text, total) {
  const arr = S.project.timeline[key] || [];
  return `<div class="lane"><span class="lbl">${label}</span>${arr.map(o => {
    const st = +o.start || 0;
    const en = key === 'overlays' ? +o.end || st + 4 : key === 'music' && o.duration ? st + +o.duration : total;
    const l = (st / (total || 1)) * 100, w = Math.max(1, ((Math.min(en, total) - st) / (total || 1)) * 100);
    return `<div class="bar ${cls}" style="left:${l}%;width:${w}%" data-sel="${key}:${o.id}" title="${esc(text(o))}">${esc(text(o))}</div>`;
  }).join('')}</div>`;
}

function previewHtml(c) {
  const src = c.proxy || c.path;
  const pv = S.preview;
  if (c.kind === 'image') return `<img src="${api.fileUrl(c.path)}" style="width:100%;max-height:44vh;object-fit:contain;background:#000;border-radius:8px">
    <div class="row" style="margin-top:8px"><b class="grow" style="flex:1">${esc(c.name)}</b>${stars(c)}<label>Seconds <input type="number" id="pv-dur" value="5" style="width:60px"></label><button id="pv-add">Add photo (A)</button></div>${noteHtml(c)}`;
  if (c.kind === 'audio') return `<audio src="${api.fileUrl(c.path)}" controls style="width:100%"></audio><div class="row" style="margin-top:8px"><b style="flex:1">${esc(c.name)}</b><button id="pv-music">Add as music</button><button class="ghost" id="pv-voice">Add as voiceover</button></div>`;
  return `<video class="player" id="pv-v" src="${api.fileUrl(src)}" controls></video>
    <div id="pv-err" class="warn small" style="display:none;margin-top:6px">This format won't preview here (often 4K HEVC). <button class="tiny" id="pv-proxy">Make preview copy</button></div>
    <div class="row" style="margin-top:8px"><b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis">${esc(c.name)}</b><span class="small muted">${c.width}×${c.height} · ${c.fps}fps · ${clock(c.duration)}</span>${stars(c)}</div>
    <div class="row" style="margin-top:6px"><button class="ghost" id="pv-in">In (I)</button><span id="pv-inv" class="small">${pv.in != null ? fmt(pv.in) : '–'}</span><button class="ghost" id="pv-out">Out (O)</button><span id="pv-outv" class="small">${pv.out != null ? fmt(pv.out) : '–'}</span>
      <button id="pv-add">Add to timeline (A)</button><span style="flex:1"></span>
      <button class="ghost tiny" id="pv-tr">${S.transcripts.has(c.id) ? 'Re-transcribe' : 'Transcribe'}</button><button class="ghost tiny" id="pv-auto">Cut out silences</button></div>
    ${noteHtml(c)}<div id="pv-trx" class="small" style="max-height:140px;overflow:auto;margin-top:6px"></div>`;
}
const stars = c => [1, 2, 3].map(n => `<span class="star ${c.rating >= n ? 'on' : ''}" data-crate="${n}">★</span>`).join('');
const noteHtml = c => `<input id="pv-note" placeholder="Note (what's in this clip)" value="${esc(c.note || '')}" style="width:100%;margin-top:6px">`;

function wirePreview(el, c) {
  const pv = S.preview, tl = S.project.timeline;
  const saveLib = () => call('project:saveLibrary', S.dir, S.library);
  $$('[data-crate]', el).forEach(s => { s.onclick = () => { const n = +s.dataset.crate; c.rating = c.rating === n ? 0 : n; saveLib(); render(); }; });
  if ($('#pv-note')) $('#pv-note').onchange = e => { c.note = e.target.value; saveLib(); };
  if (c.kind === 'audio') {
    $('#pv-music').onclick = () => { tl.music.push({ id: uid(), src: c.path, start: 0, volume: 0.35, fadeIn: 1, fadeOut: 3, duck: true }); saveProject(); render(); };
    $('#pv-voice').onclick = () => { tl.voice.push({ id: uid(), src: c.path, start: 0, volume: 1 }); saveProject(); render(); };
    return;
  }
  const add = () => {
    if (c.kind === 'image') tl.video.push({ id: uid(), type: 'image', src: c.path, duration: +($('#pv-dur').value) || 5, motion: 'zoom-in', fit: 'blur', fadeIn: 0.3, fadeOut: 0.3 });
    else {
      const a = pv.in ?? 0, b = pv.out ?? c.duration;
      if (b - a < 0.2) return toast('Out must be after In', true);
      tl.video.push({ id: uid(), type: 'clip', src: c.path, in: +a.toFixed(2), out: +b.toFixed(2), fit: 'blur', volume: 1 });
    }
    saveProject(); toast('Added'); render();
  };
  $('#pv-add').onclick = add;
  S.keyHandler = e => {
    if (S.stage !== 'edit' || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    const v = $('#pv-v');
    if (e.key === 'i' && v) { pv.in = v.currentTime; $('#pv-inv').textContent = fmt(pv.in); }
    if (e.key === 'o' && v) { pv.out = v.currentTime; $('#pv-outv').textContent = fmt(pv.out); }
    if (e.key === 'a') add();
  };
  if (c.kind !== 'video') return;
  const v = $('#pv-v');
  v.onerror = () => { $('#pv-err').style.display = ''; };
  v.onloadedmetadata = () => { if (!v.videoWidth) $('#pv-err').style.display = ''; };
  $('#pv-in').onclick = () => { pv.in = v.currentTime; $('#pv-inv').textContent = fmt(pv.in); };
  $('#pv-out').onclick = () => { pv.out = v.currentTime; $('#pv-outv').textContent = fmt(pv.out); };
  $('#pv-proxy').onclick = async () => { const r = await runJob('media:proxy', [S.dir, c]); c.proxy = r.proxy; saveLib(); render(); };
  $('#pv-tr').onclick = async () => { await runJob('ai:transcribe', [S.dir, [c]]); S.transcripts.add(c.id); render(); };
  $('#pv-auto').onclick = async () => {
    const ranges = await call('media:speech', c.path, c.duration, { minSilence: 0.6 });
    const a = pv.in ?? 0, b = pv.out ?? c.duration;
    const keep = ranges.map(r => ({ start: Math.max(r.start - 0.12, a), end: Math.min(r.end + 0.15, b) })).filter(r => r.end - r.start > 0.4);
    keep.forEach(r => tl.video.push({ id: uid(), type: 'clip', src: c.path, in: +r.start.toFixed(2), out: +r.end.toFixed(2), fit: 'blur', volume: 1, label: 'cut' }));
    saveProject(); toast(`Added ${keep.length} speaking parts`); render();
  };
  if (S.transcripts.has(c.id)) call('project:transcript', S.dir, c.id).then(tr => {
    if (!tr) return;
    $('#pv-trx').innerHTML = tr.segments.map(s => `<a href="#" data-seek="${s.start}" data-end="${s.end}">${fmt(s.start)}</a> ${esc(s.text)}`).join('<br>');
    $$('[data-seek]', el).forEach(a => { a.onclick = e => { e.preventDefault(); v.currentTime = +a.dataset.seek; pv.in = +a.dataset.seek; pv.out = +a.dataset.end; $('#pv-inv').textContent = fmt(pv.in); $('#pv-outv').textContent = fmt(pv.out); v.play(); }; });
  });
}
document.addEventListener('keydown', e => S.keyHandler && S.keyHandler(e));
document.addEventListener('mouseover', e => { if (e.target.classList && e.target.classList.contains('hoverplay')) e.target.play().catch(() => {}); });
document.addEventListener('mouseout', e => { if (e.target.classList && e.target.classList.contains('hoverplay')) e.target.pause(); });

function propsHtml(laneKey, it) {
  const f = (k, label, type = 'number', extra = '') => `<label>${label}${type === 'select' ? extra : `<input type="${type}" ${type === 'number' ? 'step="0.1"' : ''} data-k="${k}" value="${esc(it[k] ?? '')}">`}</label>`;
  const sel = (k, opts) => `<select data-k="${k}">${opts.map(o => `<option ${it[k] === o ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
  let body = '';
  if (laneKey === 'video') {
    if (it.type === 'clip') body = f('in', 'In (s)') + f('out', 'Out (s)') + f('volume', 'Volume') + f('fit', 'Fit', 'select', sel('fit', ['blur', 'fit', 'fill']));
    if (it.type === 'image') body = f('duration', 'Seconds') + f('motion', 'Motion', 'select', sel('motion', ['zoom-in', 'zoom-out', 'pan-left', 'pan-right', 'none'])) + f('fit', 'Fit', 'select', sel('fit', ['blur', 'fit', 'fill']));
    if (it.type === 'title') body = `<label style="grid-column:span 2">Title<input data-k="text" value="${esc(it.text || '')}"></label><label style="grid-column:span 2">Subtitle<input data-k="sub" value="${esc(it.sub || '')}"></label>` + f('duration', 'Seconds') + f('bg', 'Background', 'text');
    body += f('fadeIn', 'Fade in') + f('fadeOut', 'Fade out') + f('chapter', 'Chapter name', 'text') + f('label', 'Label', 'text');
  } else if (laneKey === 'overlays') {
    body = f('start', 'Start (s)') + f('end', 'End (s)');
    if (it.type !== 'image') body += `<label style="grid-column:span 2">Text<input data-k="text" value="${esc(it.text || '')}"></label>`;
    if (it.type === 'lowerthird' || it.type === 'subscribe') body += `<label style="grid-column:span 2">Second line<input data-k="sub" value="${esc(it.sub || '')}"></label>`;
    if (it.type === 'text' || it.type === 'image') body += f('position', 'Position', 'select', sel('position', ['center', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right'])) + f('size', 'Size (0-1)');
    if (it.type === 'text') body += `<label><input type="checkbox" data-k="box" ${it.box ? 'checked' : ''}> dark box</label>`;
  } else if (laneKey === 'music') {
    body = f('start', 'Starts at (s)') + f('in', 'From song (s)') + f('duration', 'Length (s)') + f('volume', 'Volume') + f('fadeIn', 'Fade in') + f('fadeOut', 'Fade out') + `<label><input type="checkbox" data-k="duck" ${it.duck !== false ? 'checked' : ''}> duck under speech</label>`;
  } else if (laneKey === 'voice') {
    body = f('start', 'Starts at (s)') + f('in', 'Skip first (s)') + f('volume', 'Volume');
  }
  return `<div class="row"><h3 style="margin:0">${esc(laneKey === 'video' ? it.type : laneKey === 'overlays' ? it.type : laneKey)}</h3><span class="small muted">${esc(base(it.src))}</span><span style="flex:1"></span>
    ${laneKey === 'video' ? '<button class="ghost tiny" data-mv="-1">◀ Earlier</button><button class="ghost tiny" data-mv="1">Later ▶</button><button class="ghost tiny" data-dup>Duplicate</button>' : ''}<button class="danger tiny" data-del>Remove</button><button class="ghost tiny" data-done>Done</button></div>
    <div class="props" style="margin-top:10px">${body}</div>
    ${laneKey === 'video' && it.type === 'clip' ? '<div class="row" style="margin-top:8px"><button class="ghost tiny" data-pvsrc>Open source in preview</button></div>' : ''}`;
}
function wireProps(el, laneKey, it) {
  const arr = S.project.timeline[laneKey];
  $$('[data-k]', el).forEach(i => { i.onchange = () => {
    const k = i.dataset.k;
    it[k] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? (i.value === '' ? undefined : +i.value) : i.value;
    saveProject(); render();
  }; });
  $('[data-del]', el).onclick = () => { arr.splice(arr.indexOf(it), 1); S.sel = null; saveProject(); render(); };
  $('[data-done]', el).onclick = () => { S.sel = null; render(); };
  $$('[data-mv]', el).forEach(b => { b.onclick = () => { const i = arr.indexOf(it), j = i + +b.dataset.mv; if (j < 0 || j >= arr.length) return; arr.splice(i, 1); arr.splice(j, 0, it); saveProject(); render(); }; });
  if ($('[data-dup]', el)) $('[data-dup]', el).onclick = () => { const c = { ...it, id: uid() }; arr.splice(arr.indexOf(it) + 1, 0, c); S.sel = { lane: laneKey, id: c.id }; saveProject(); render(); };
  if ($('[data-pvsrc]', el)) $('[data-pvsrc]', el).onclick = () => { const c = libByPath(it.src); if (c) { S.preview = { id: c.id, in: it.in, out: it.out }; render(); } else toast('That file is not in the library. Rescan.', true); };
}

// ---------- 8. Premiere & feedback ----------
VIEWS.premiere = async el => {
  const exportsList = await call('render:exports', S.dir);
  const draft = S.premiereFile || (exportsList[0] && exportsList[0].path);
  const notes = (S.docs['feedback.md'] || '').split('\n').map((l, i) => ({ i, l, m: /^\s*-\s*\[( |x)\]\s*(\d+):(\d{2})\s*(.*)$/.exec(l) })).filter(x => x.m);
  el.innerHTML = head('Premiere & feedback', 'Render a quick draft, watch it with family, and drop notes at the exact moment. Then fix and premiere again.') + `
  <div class="cols"><div><div class="card">
    ${draft ? `<video class="player" id="pr-v" src="${api.fileUrl(draft)}" controls></video><div class="small muted" style="margin-top:6px">${esc(base(draft))}</div>` : '<p class="muted">No render yet.</p>'}
    <div class="row" style="margin-top:10px"><button id="pr-draft">Render a draft (540p, fast)</button><select id="pr-pick">${exportsList.map(x => `<option value="${esc(x.path)}" ${x.path === draft ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select><button class="ghost" id="pr-full">Full screen</button></div>
    <div class="progress" style="margin-top:10px"><div id="pr-bar"></div></div><div class="small muted" id="pr-stage"></div></div></div>
  <div><div class="card"><h3>Notes</h3>
    <div class="row"><input id="pr-note" placeholder="What did you notice? (Enter adds it at the current time)" style="flex:1"><input id="pr-who" placeholder="who" style="width:80px"></div>
    <div class="list" style="margin-top:10px">${notes.map(n => `<div class="item"><input type="checkbox" data-nchk="${n.i}" ${n.m[1] === 'x' ? 'checked' : ''}><a href="#" data-nseek="${+n.m[2] * 60 + +n.m[3]}">${n.m[2]}:${n.m[3]}</a><span class="grow" title="${esc(n.m[4])}">${esc(n.m[4])}</span></div>`).join('') || '<p class="muted small">No notes yet.</p>'}</div>
    <div class="row" style="margin-top:8px"><button class="ghost" id="pr-plan">Turn notes into an edit plan</button>${backendNote('write')}</div>
    <div class="ai-out" id="pr-out" style="margin-top:8px;display:none"></div></div></div></div>`;
  const v = $('#pr-v');
  $('#pr-pick').onchange = e => { S.premiereFile = e.target.value; render(); };
  $('#pr-full').onclick = () => v && v.requestFullscreen();
  $('#pr-draft').onclick = async () => {
    await saveProject(true);
    const r = await runJob('render:start', [S.dir, S.project, 'Draft preview (540p, fast)'], { onProgress: j => { if (j.pct != null) $('#pr-bar').style.width = (j.pct * 100) + '%'; if (j.stage) $('#pr-stage').textContent = j.stage; } });
    S.premiereFile = r.file; render();
  };
  $('#pr-note').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !e.target.value.trim()) return;
    const t = v ? v.currentTime : 0;
    const who = $('#pr-who').value.trim();
    saveDoc('feedback.md', (S.docs['feedback.md'] || '# Premiere feedback\n').replace(/\n*$/, '\n') + `- [ ] ${clock(t)} ${e.target.value.trim()}${who ? ' (' + who + ')' : ''}  _${base(S.premiereFile || draft || '')}_\n`);
    e.target.value = ''; render();
  });
  $$('[data-nseek]', el).forEach(a => { a.onclick = e => { e.preventDefault(); if (v) { v.currentTime = +a.dataset.nseek; v.play(); } }; });
  $$('[data-nchk]', el).forEach(c => { c.onchange = () => { const lines = S.docs['feedback.md'].split('\n'); lines[+c.dataset.nchk] = lines[+c.dataset.nchk].replace(/\[( |x)\]/, c.checked ? '[x]' : '[ ]'); saveDoc('feedback.md', lines.join('\n')); }; });
  $('#pr-plan').onclick = async () => { $('#pr-out').style.display = 'block'; await aiWrite(`Premiere feedback (timestamps are in the draft):\n${S.docs['feedback.md']}\n\nGroup these notes into a short, prioritized edit plan. Merge duplicates, flag anything that conflicts, keep timestamps.`, '#pr-out'); };
};

// ---------- 9. Render & publish ----------
VIEWS.render = async el => {
  const p = S.project;
  p.fundraiser = p.fundraiser || {}; p.captions = p.captions || {};
  const exportsList = await call('render:exports', S.dir);
  const info = await call('render:info', p);
  el.innerHTML = head('Render & publish', `Final render, captions, the fundraiser card and the description. Length ${clock(info.duration)}.`) + `
  <div class="grid2"><div>
    <div class="card"><h3>Render</h3>
      <label class="block">Format<select data-p="profile">${Object.keys(S.profiles).map(k => `<option>${esc(k)}</option>`).join('')}</select></label>
      <div class="row" style="margin-top:10px"><label><input type="checkbox" data-p="captions.enabled"> Captions from transcripts</label>
        <select data-p="captions.mode"><option value="sidecar">as .srt file (YouTube)</option><option value="burned">burned in (Shorts, Reels)</option></select></div>
      <div class="row" style="margin-top:12px"><button id="r-go">Render</button><button class="ghost" id="r-open">Open exports folder</button></div>
      <div class="progress" style="margin-top:12px"><div id="r-bar"></div></div><div class="small muted" id="r-stage"></div>
      <pre class="small muted" id="r-log" style="max-height:120px;overflow:auto;white-space:pre-wrap"></pre>
      <div class="list">${exportsList.map(x => `<div class="item"><span class="grow">${esc(x.name)}</span><button class="ghost tiny" data-xshow="${esc(x.path)}">Show</button><button class="ghost tiny" data-xplay="${esc(x.path)}">Play</button></div>`).join('')}</div></div>
    <div class="card"><h3>Fundraiser card</h3>
      <p class="small muted">A card with the link and a QR code, as the last part of the video or in a corner during it. The link also goes in the description.</p>
      <label><input type="checkbox" data-p="fundraiser.enabled"> Show the fundraiser card</label>
      <label class="block" style="margin-top:8px">Link<input data-p="fundraiser.url" placeholder="https://…"></label>
      <label class="block" style="margin-top:8px">Headline<input data-p="fundraiser.title" data-suggest placeholder="Support the fundraiser"></label>
      <label class="block" style="margin-top:8px">Line under it<input data-p="fundraiser.note" placeholder="In memory of …"></label>
      <div class="row" style="margin-top:8px"><label><input type="checkbox" data-p="fundraiser.showQr"> QR code</label>
        <select data-p="fundraiser.placement"><option value="end">End card</option><option value="overlay">Corner card during video</option></select>
        <label>at (s) <input type="number" data-p="fundraiser.at" style="width:70px"></label><label>for (s) <input type="number" data-p="fundraiser.duration" style="width:60px"></label></div></div>
  </div><div>
    <div class="card"><h3>Description</h3>
      <div class="row" style="margin-bottom:8px"><button class="ghost" id="d-ai">Draft with AI</button><button class="ghost" id="d-ch">Insert chapters</button><button class="ghost" id="d-fund">Insert fundraiser link</button><button class="ghost" id="d-copy">Copy</button></div>
      ${docEditor('description.md', 18)}
      <p class="small muted">Chapters come from the "Chapter name" field on timeline parts: ${info.chapters.length ? esc(info.chapters.join(' · ')) : 'none set yet'}.</p></div>
  </div></div>`;
  bind(el, () => { if (S.stage === 'render') { /* keep inputs live */ } });
  bindDocs(el);
  $('#r-open').onclick = () => call('shell:open', S.dir + (api.platform === 'win32' ? '\\exports' : '/exports'));
  $$('[data-xshow]', el).forEach(b => { b.onclick = () => call('shell:show', b.dataset.xshow); });
  $$('[data-xplay]', el).forEach(b => { b.onclick = () => call('shell:open', b.dataset.xplay); });
  $('#r-go').onclick = async () => {
    await saveProject(true);
    $('#r-go').disabled = true; $('#r-log').textContent = '';
    try {
      const r = await runJob('render:start', [S.dir, S.project, S.project.profile], {
        onProgress: j => { if (j.pct != null) $('#r-bar').style.width = (j.pct * 100) + '%'; if (j.stage) $('#r-stage').textContent = j.stage; },
        onLog: s => { $('#r-log').textContent += s + '\n'; }
      });
      toast('Rendered ' + base(r.file)); call('shell:show', r.file); render();
    } finally { const b = $('#r-go'); if (b) b.disabled = false; }
  };
  const ed = $('[data-doc="description.md"]');
  const put = s => { ed.value = (ed.value.replace(/\s*$/, '') + '\n\n' + s).trim() + '\n'; saveDoc('description.md', ed.value); };
  $('#d-ch').onclick = async () => { const i = await call('render:info', S.project); if (!i.chapters.length) return toast('Set "Chapter name" on some timeline parts first', true); put(i.chapters.join('\n')); };
  $('#d-fund').onclick = () => { const f = S.project.fundraiser; if (!f.url) return toast('Add the fundraiser link first', true); put(`${f.title || 'Support the fundraiser'}: ${f.url}`); };
  $('#d-copy').onclick = () => { navigator.clipboard.writeText(ed.value); toast('Copied'); };
  $('#d-ai').onclick = async () => {
    const f = S.project.fundraiser;
    const t = await aiWrite(`Write the YouTube description for this video: 2 short paragraphs in the creator's voice, then a line for the fundraiser${f.url ? ' (' + f.url + ')' : ''} if relevant, then 5 relevant hashtags. No chapters (added separately).`, null);
    ed.value = t + '\n'; saveDoc('description.md', ed.value);
  };
};

// ---------- 10. Wrap-up ----------
VIEWS.wrap = el => {
  const p = S.project; p.wrapup = p.wrapup || {};
  const w = p.wrapup;
  const sep = api.platform === 'win32' ? '\\' : '/';
  const projName = base(S.dir);
  const masterDest = S.settings.masterRoot ? S.settings.masterRoot.replace(/[\\/]$/, '') + sep + projName : '';
  const backupDest = S.settings.backupRoot ? S.settings.backupRoot.replace(/[\\/]$/, '') + sep + projName : '';
  const step = (k, title, desc, btn) => `<div class="item"><input type="checkbox" data-w="${k}" ${w[k] ? 'checked' : ''}><span class="grow"><b>${title}</b><div class="small muted" style="white-space:normal">${desc}</div></span>${btn || ''}</div>`;
  el.innerHTML = head('Wrap-up', 'Log it, file it on the master SSD, back it up, post it. Nothing here deletes your files; copies skip what is already there.') + `
  <div class="card list">
    ${step('logged', 'Log the footage used', 'Writes shoots.txt listing every shoot folder and clip this video uses, so you can pull it back from the archive later.', '<button class="ghost" id="w-log">Write shoots.txt</button>')}
    ${step('master', 'Copy the project to the master SSD', masterDest ? esc(masterDest) : 'Set the master SSD folder in AI setup.', `<button class="ghost" id="w-master" ${masterDest && masterDest !== S.dir ? '' : 'disabled'}>${masterDest === S.dir ? 'Already there' : 'Copy'}</button>`)}
    ${step('backup', 'Back up to the archive drive (optional)', backupDest ? esc(backupDest) : 'Set a backup folder in AI setup.', `<button class="ghost" id="w-backup" ${backupDest ? '' : 'disabled'}>Copy</button>`)}
    ${step('scratch', 'Clear render scratch', 'Empties .iapyx/work (temporary render parts the app made). Thumbnails, transcripts and exports stay.', '<button class="ghost" id="w-scratch">Clear</button>')}
    ${step('posted', 'Posted', `<input data-p="wrapup.url" placeholder="Video link once it's live" style="width:100%;margin-top:4px">`)}
  </div><div id="w-out" class="small muted"></div>`;
  bind(el);
  $$('[data-w]', el).forEach(c => { c.onchange = () => { w[c.dataset.w] = c.checked; saveProject(); }; });
  $('#w-log').onclick = async () => {
    const used = new Set([...p.timeline.video, ...p.timeline.music, ...p.timeline.voice].map(x => x.src).filter(Boolean).map(abs));
    const lines = [`# ${p.name}`, `Logged ${new Date().toISOString().slice(0, 10)}`, '', 'Shoot folders:', ...p.sources.map(s => '  ' + s), '', 'Files used:', ...[...used].sort().map(s => '  ' + s), ''];
    const f = await call('wrap:logShoots', S.dir, lines.join('\n'));
    w.logged = true; saveProject(); toast('Wrote ' + f); render();
  };
  const copy = async (dest, key) => { const r = await runJob('wrap:copy', [S.dir, dest]); w[key] = true; saveProject(); $('#w-out').textContent = `Copied ${r.copied} files, ${r.skipped} already up to date → ${r.dest}`; render(); };
  if ($('#w-master')) $('#w-master').onclick = () => copy(masterDest, 'master');
  if ($('#w-backup')) $('#w-backup').onclick = () => copy(backupDest, 'backup');
  $('#w-scratch').onclick = async () => { await call('wrap:clearScratch', S.dir); w.scratch = true; saveProject(); toast('Render scratch cleared'); render(); };
};

// ---------- boot ----------
(async () => {
  renderPlayer();
  S.settings = await call('settings:get');
  S.profiles = await call('media:profiles');
  S.stage = S.settings.setupDone ? 'home' : 'setup';
  render();
})();
