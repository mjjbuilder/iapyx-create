/* Stages 1-5: title & thumbnail, music, script, shot list & footage, voiceover. */

function head(title, sub) { return `<div class="stagehead"><h1>${esc(title)}</h1><p class="muted">${sub}</p></div>`; }
function backendNote(task) {
  const cfg = S.settings && S.settings.ai[task];
  if (!cfg) return '';
  return cfg.backend === 'local' ? `<span class="pill">local · ${esc(cfg.model)}</span>` : `<span class="pill warn">cloud · ${esc(cfg.backend)}</span>`;
}
function aspectOf() { const p = S.profiles[S.project.profile] || { width: 16, height: 9 }; return p.width / p.height; }

// ---------- 1. Title & thumbnail ----------
VIEWS.title = async el => {
  const p = S.project;
  const thumbs = await call('project:assets', S.dir, 'thumbnails');
  el.innerHTML = head('Title & thumbnail', 'Decide what people click on first. Everything else serves this.') + `
  <div class="cols"><div>
    <div class="card"><label class="block">Working title<input id="t-title" data-p="workingTitle" placeholder="${esc(p.name)}"></label>
      <div class="row" style="margin-top:10px"><button id="t-brain">Brainstorm 10 titles</button><button class="ghost" id="t-thumbideas">Thumbnail ideas</button>${backendNote('write')}</div>
      <div class="ai-out" id="t-out" style="margin-top:10px;display:none"></div>
      <div class="row" style="margin-top:6px"><button class="ghost tiny" id="t-keep" style="display:none">Add these to the brief</button></div></div>
    <div class="card"><h3>Brief</h3><p class="small muted">What the video is, who it's for, title and thumbnail ideas, music references. The assistant reads this.</p>${docEditor('brief.md', 14)}</div>
  </div><div>
    <div class="card"><h3>Thumbnail</h3>
      <div class="thumbprev">${p.thumbnail ? `<img src="${api.fileUrl(abs(p.thumbnail))}">` : ''}<div class="t" id="t-prev">${esc(p.thumbText || p.workingTitle || p.name)}</div></div>
      <label class="block" style="margin-top:10px">Text on thumbnail (preview only)<input data-p="thumbText"></label>
      <label class="block" style="margin-top:10px">Image prompt<textarea id="t-prompt" rows="3" data-p="thumbPrompt" placeholder="e.g. cinematic portrait of a father and son silhouetted at sunset, warm light, emotional, space for text on the left"></textarea></label>
      <div class="row" style="margin-top:8px"><button id="t-gen">Generate 2</button><button class="ghost" id="t-imp">Import image</button>${backendNote('image')}</div></div>
    <div class="thumbs">${thumbs.filter(t => t.kind === 'image').map(t => `<div class="thumb ${abs(p.thumbnail) === t.path ? 'sel' : ''}" data-th="${esc(t.path)}"><img src="${api.fileUrl(t.path)}"><div class="cap">${esc(t.name)}</div></div>`).join('')}</div>
  </div></div>`;
  bind(el, inp => { if (inp.dataset.p === 'thumbText' || inp.dataset.p === 'workingTitle') $('#t-prev').textContent = p.thumbText || p.workingTitle || p.name; });
  bindDocs(el);
  const out = $('#t-out');
  $('#t-brain').onclick = async () => { out.style.display = 'block'; await aiWrite('Write 10 YouTube title options for this video. Mix emotional, curiosity and plain-spoken styles. Under 60 characters each. One per line, no numbering.', out); $('#t-keep').style.display = ''; };
  $('#t-thumbideas').onclick = async () => { out.style.display = 'block'; await aiWrite('Give 5 thumbnail concepts for this video. For each: the image, the 2-4 words of text, and a one-line image-generation prompt. Keep them honest to the story.', out); $('#t-keep').style.display = ''; };
  $('#t-keep').onclick = () => { saveDoc('brief.md', (S.docs['brief.md'] || '') + '\n\n' + out.textContent); render(); };
  $('#t-gen').onclick = async () => {
    if (!p.thumbPrompt) return toast('Write an image prompt first', true);
    for (let i = 0; i < 2; i++) runJob('ai:generate', [S.dir, 'image', { prompt: p.thumbPrompt, aspect: 16 / 9, name: 'thumb' }]).then(() => S.stage === 'title' && render());
    toast('Generating thumbnails…');
  };
  $('#t-imp').onclick = async () => { const f = await call('dialog:files', 'Thumbnail images', ['image']); if (f.length) { await call('project:importAssets', S.dir, 'thumbnails', f); render(); } };
  $$('[data-th]', el).forEach(t => { t.onclick = () => { p.thumbnail = rel(t.dataset.th); saveProject(); render(); }; });
};

// ---------- 2. Music ----------
VIEWS.music = async el => {
  const p = S.project;
  p.references = p.references || []; p.playlist = p.playlist || [];
  const files = await call('project:assets', S.dir, 'music');
  // anything in assets/music that isn't on the playlist yet (e.g. imported by hand)
  for (const f of files) if (f.kind === 'audio' && !p.playlist.some(t => abs(t.src) === f.path)) p.playlist.push({ src: rel(f.path), title: f.name, rating: 0 });
  setPlaylist(p.playlist);
  const cfg = S.settings.ai.music;
  el.innerHTML = head('Music', 'Generate the soundtrack first and keep it playing while you write. All generated music is royalty-free.') + `
  <div class="cols"><div>
    <div class="card"><h3>References</h3><p class="small muted">Paste Spotify or YouTube links to songs with the feeling you want. They are never downloaded; the writer model turns what it knows about them into a style prompt.</p>
      <div class="list">${p.references.map((r, i) => `<div class="item"><span class="grow"><a href="#" data-ext="${esc(r.url)}">${esc(r.url)}</a> <span class="muted">${esc(r.note || '')}</span></span><button class="ghost tiny" data-delref="${i}">Remove</button></div>`).join('')}</div>
      <div class="row"><input id="m-ref" placeholder="https://open.spotify.com/track/… or https://youtu.be/…" style="flex:2"><input id="m-refnote" placeholder="what you like about it" style="flex:1"><button class="ghost" id="m-addref">Add</button></div>
      <div class="row" style="margin-top:8px"><button class="ghost" id="m-toprompt">Turn references into a prompt</button>${backendNote('write')}</div></div>
    <div class="card"><h3>Generate</h3>
      <label class="block">Style prompt (genre, instruments, mood, tempo)<textarea data-p="musicPrompt" rows="3" placeholder="cinematic ambient piano, soft strings, warm analog pads, slow 70 bpm, hopeful, emotional build"></textarea></label>
      <label class="block" style="margin-top:8px">Lyrics (leave empty for instrumental)<textarea data-p="musicLyrics" rows="3" placeholder="[verse]&#10;…"></textarea></label>
      <div class="row" style="margin-top:8px"><label>Seconds <input type="number" data-p="musicSeconds" style="width:80px" placeholder="120"></label><label>Variations <input type="number" id="m-n" value="2" min="1" max="6" style="width:60px"></label>
      <button id="m-gen">Generate</button><button class="ghost" id="m-imp">Import track</button>${backendNote('music')}</div>
      <p class="small muted" style="margin-top:8px">${cfg.backend === 'local' ? 'ACE-Step is Apache 2.0: you own what it makes and can monetize it.' : 'ElevenLabs Music is cleared for commercial use on paid plans.'} Imported tracks are your responsibility to license.</p></div>
  </div><div>
    <div class="card"><h3>Playlist</h3><p class="small muted">Plays in the bar at the bottom on every page. Star the ones that fit, then add them to the video.</p>
    <div class="list">${p.playlist.map((t, i) => `<div class="item"><button class="ghost tiny" data-play="${i}">▶</button><span class="grow" title="${esc(t.prompt || '')}">${esc(t.title || base(t.src))}<div class="small muted">${esc((t.prompt || '').slice(0, 80))}</div></span>
      ${[1, 2, 3].map(n => `<span class="star ${t.rating >= n ? 'on' : ''}" data-rate="${i}:${n}">★</span>`).join('')}
      <button class="ghost tiny" data-use="${i}">Use in video</button></div>`).join('') || '<p class="muted">Nothing yet.</p>'}</div></div>
  </div></div>`;
  bind(el);
  $$('[data-ext]', el).forEach(a => { a.onclick = e => { e.preventDefault(); call('shell:external', a.dataset.ext); }; });
  $('#m-addref').onclick = () => { const url = $('#m-ref').value.trim(); if (!url) return; p.references.push({ url, note: $('#m-refnote').value.trim() }); saveProject(); render(); };
  $$('[data-delref]', el).forEach(b => { b.onclick = () => { p.references.splice(+b.dataset.delref, 1); saveProject(); render(); }; });
  $('#m-toprompt').onclick = async () => {
    const refs = p.references.map(r => `- ${r.url}${r.note ? ' (' + r.note + ')' : ''}`).join('\n');
    const t = await aiWrite(`These songs are references for the feel of this video's soundtrack:\n${refs || '(none given; use the brief and script)'}\n\nWrite ONE music-generation style prompt (comma-separated tags: genre, instruments, mood, tempo in bpm, production style). Do not name artists or songs. Output only the prompt.`, null);
    p.musicPrompt = t.replace(/^["'`]+|["'`]+$/g, '').split('\n')[0]; saveProject(); render();
  };
  $('#m-gen').onclick = async () => {
    if (!p.musicPrompt) return toast('Write a style prompt first', true);
    const n = Math.max(1, Math.min(6, +$('#m-n').value || 1));
    toast(`Generating ${n} track${n > 1 ? 's' : ''}…`);
    for (let i = 0; i < n; i++) {
      runJob('ai:generate', [S.dir, 'music', { prompt: p.musicPrompt, lyrics: p.musicLyrics || '', instrumental: !p.musicLyrics, seconds: +p.musicSeconds || 120, name: 'track' }]).then(r => {
        for (const f of r.files.filter(f => /\.(mp3|wav|flac|ogg|opus|m4a)$/i.test(f))) p.playlist.push({ src: rel(f), title: base(f), prompt: p.musicPrompt, rating: 0, created: Date.now() });
        saveProject(); if (S.stage === 'music') render();
      });
    }
  };
  $('#m-imp').onclick = async () => { const f = await call('dialog:files', 'Music you have a license for', ['audio']); if (f.length) { await call('project:importAssets', S.dir, 'music', f); render(); } };
  $$('[data-play]', el).forEach(b => { b.onclick = () => playAt(+b.dataset.play); });
  $$('[data-rate]', el).forEach(s => { s.onclick = () => { const [i, n] = s.dataset.rate.split(':').map(Number); p.playlist[i].rating = p.playlist[i].rating === n ? 0 : n; saveProject(); render(); }; });
  $$('[data-use]', el).forEach(b => { b.onclick = () => {
    const t = p.playlist[+b.dataset.use];
    p.timeline.music.push({ id: uid(), src: t.src, start: 0, in: 0, volume: 0.35, fadeIn: 1, fadeOut: 3, duck: true });
    saveProject(); toast('Added to the music track. Adjust its start and volume in Edit.');
  }; });
};

// ---------- 3. Script ----------
VIEWS.script = el => {
  const words = (S.docs['script.md'] || '').replace(/[#>*_\-\[\]]/g, ' ').split(/\s+/).filter(Boolean).length;
  el.innerHTML = head('Script', 'Write while the music plays. Read time is at a natural 150 words a minute.') + `
  <div class="cols"><div><div class="card">${docEditor('script.md', 26)}
    <div class="row small muted" style="margin-top:6px"><span id="s-wc">${words} words · about ${clock(words / 150 * 60)} spoken</span></div></div></div>
  <div><div class="card"><h3>Writing help</h3>${backendNote('write')}
    <div class="row" style="margin-top:10px;flex-direction:column;align-items:stretch">
      <button class="ghost" data-act="outline">Outline from the brief</button>
      <button class="ghost" data-act="hook">Five opening hooks</button>
      <button class="ghost" data-act="tighten">Tighten the script</button>
      <button class="ghost" data-act="feedback">Honest notes on the script</button>
      <button class="ghost" data-act="shots">Make a shot list</button>
      <button class="ghost" data-act="broll">AI b-roll ideas per section</button></div>
    <div class="ai-out" id="s-out" style="margin-top:10px;display:none"></div>
    <div class="row" style="margin-top:6px"><button class="ghost tiny" id="s-append" style="display:none">Append to script</button><button class="ghost tiny" id="s-replace" style="display:none">Replace script</button></div></div></div></div>`;
  bindDocs(el);
  $('[data-doc="script.md"]', el).addEventListener('input', e => {
    const w = e.target.value.replace(/[#>*_\-\[\]]/g, ' ').split(/\s+/).filter(Boolean).length;
    $('#s-wc').textContent = `${w} words · about ${clock(w / 150 * 60)} spoken`;
  });
  const out = $('#s-out');
  const ACTS = {
    outline: 'Write a section-by-section outline for this video (hook, story beats, turning point, ending, call to action). Use ## headings with 2-3 bullet points each.',
    hook: 'Write 5 different opening hooks (first 15 seconds, spoken) for this video. Number them.',
    tighten: 'Rewrite the script tighter and more natural to say out loud. Keep the voice, the facts and every story beat. Output the full script.',
    feedback: 'Give honest, specific notes on this script: where it drags, what is unclear, what lands. Bullet points, most important first.',
    shots: 'From this script, write a shot list of footage to film (talking head setups, b-roll, photos to scan). Markdown checklist "- [ ] ..." grouped by section.',
    broll: 'For each section of the script, suggest 2 AI-generated b-roll shots as video-generation prompts (subject, action, camera, light, mood). Group by section heading.'
  };
  $$('[data-act]', el).forEach(b => { b.onclick = async () => {
    out.style.display = 'block';
    const t = await aiWrite(ACTS[b.dataset.act], out);
    if (b.dataset.act === 'shots') { saveDoc('shotlist.md', (S.docs['shotlist.md'] || '# Shot list\n') + '\n' + t + '\n'); toast('Added to the shot list (stage 4)'); }
    $('#s-append').style.display = ''; $('#s-replace').style.display = b.dataset.act === 'tighten' ? '' : 'none';
  }; });
  $('#s-append').onclick = () => { saveDoc('script.md', (S.docs['script.md'] || '') + '\n\n' + out.textContent); render(); };
  $('#s-replace').onclick = () => { saveDoc('script.md', out.textContent); render(); };
};

// ---------- 4. Shot list & footage ----------
VIEWS.shoot = async el => {
  const p = S.project;
  const shoots = await call('project:shoots');
  const counts = {}; for (const c of S.library) counts[c.source] = (counts[c.source] || 0) + 1;
  el.innerHTML = head('Shot list & footage', 'Film what the script needs, then link the shoot folders. Footage is read where it is and never moved or changed.') + `
  <div class="cols"><div><div class="card"><h3>Shot list</h3>${docEditor('shotlist.md', 20)}</div></div>
  <div><div class="card"><h3>Footage in this video</h3>
    <div class="list">${p.sources.map((s, i) => `<div class="item"><span class="grow">${esc(base(s))}<div class="small muted">${esc(s)} · ${counts[s] || 0} files</div></span><button class="ghost tiny" data-unlink="${i}">Unlink</button></div>`).join('') || '<p class="muted">No shoots linked yet.</p>'}</div>
    <div class="row"><button id="f-scan">Scan footage</button><button class="ghost" id="f-browse">Link another folder…</button></div>
    <p class="small muted" style="margin-top:6px">Scanning reads each file's length and size and makes a small thumbnail in the project's .iapyx folder.</p></div>
    <div class="card"><h3>Shoots on your drives</h3><input id="f-filter" placeholder="Filter shoots" style="width:100%;margin-bottom:8px">
    <div class="list" id="f-shoots" style="max-height:420px;overflow:auto">${shoots.map(s => `<div class="item" data-name="${esc(s.name.toLowerCase())}"><span class="grow">${esc(s.name)}<div class="small muted">${esc(s.root)}</div></span>${p.sources.includes(s.path) ? '<span class="pill ok">linked</span>' : `<button class="ghost tiny" data-link="${esc(s.path)}">Link</button>`}</div>`).join('') || `<p class="muted">No shoot folders found in ${esc((S.settings.footageRoots || []).join(', ') || 'your footage folders')}. Set them in AI setup.</p>`}</div></div>
  </div></div>`;
  bindDocs(el);
  $('#f-filter').oninput = e => $$('#f-shoots [data-name]').forEach(r => { r.style.display = r.dataset.name.includes(e.target.value.toLowerCase()) ? '' : 'none'; });
  $$('[data-link]', el).forEach(b => { b.onclick = () => { p.sources.push(b.dataset.link); saveProject(true); render(); }; });
  $$('[data-unlink]', el).forEach(b => { b.onclick = () => { p.sources.splice(+b.dataset.unlink, 1); saveProject(true); render(); }; });
  $('#f-browse').onclick = async () => { const d = await call('dialog:folder', 'Link a footage folder (read-only)', (S.settings.footageRoots || [])[0]); if (d && !p.sources.includes(d)) { p.sources.push(d); saveProject(true); render(); } };
  $('#f-scan').onclick = async () => { await saveProject(true); S.library = await runJob('project:scan', [S.dir]); toast(`${S.library.length} files in the library`); render(); };
};

// ---------- 5. Voiceover ----------
VIEWS.voice = async el => {
  const p = S.project;
  const takes = (await call('project:assets', S.dir, 'voiceover')).filter(t => t.kind === 'audio' || /\.webm$/i.test(t.name));
  const devices = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(d => d.kind === 'audioinput');
  el.innerHTML = head('Voiceover', 'Read from the prompter and record takes straight into the project. Music keeps playing in the bar if you want it; use headphones.') + `
  <div class="cols"><div>
    <div class="prompter" id="v-prompt">${esc(S.docs['script.md'] || 'Write the script first.').replace(/\n/g, '<br>')}</div>
    <div class="row" style="margin-top:10px">
      <select id="v-dev">${devices.map(d => `<option value="${esc(d.deviceId)}">${esc(d.label || 'Microphone')}</option>`).join('')}</select>
      <button id="v-rec">● Record</button><span id="v-time" class="muted">0:00</span>
      <label>Scroll <input type="range" id="v-speed" min="0" max="80" value="${p.prompterSpeed ?? 25}"></label>
      <label>Size <input type="range" id="v-size" min="18" max="56" value="${p.prompterSize ?? 30}"></label></div>
    <p class="small muted">Space starts and stops the scroll while not recording. Recording uses your microphone with echo cancellation and noise suppression off for a natural sound.</p>
  </div><div><div class="card"><h3>Takes</h3><div class="list">${takes.map(t => `<div class="item"><span class="grow">${esc(t.name)}</span><button class="ghost tiny" data-vplay="${esc(t.path)}">▶</button><button class="ghost tiny" data-vuse="${esc(t.path)}">Use in video</button></div>`).join('') || '<p class="muted">No takes yet.</p>'}</div>
    <audio id="v-audio" controls style="width:100%;margin-top:8px"></audio>
    <div class="row" style="margin-top:8px"><button class="ghost" id="v-imp">Import audio</button></div></div>
    <div class="card"><h3>In the video</h3><div class="list">${(p.timeline.voice || []).map((v, i) => `<div class="item"><span class="grow">${esc(base(v.src))}</span><label>start <input type="number" step="0.1" style="width:70px" data-vstart="${i}" value="${v.start || 0}"></label><button class="ghost tiny" data-vdel="${i}">Remove</button></div>`).join('') || '<p class="muted small">Nothing on the voice track yet.</p>'}</div></div>
  </div></div>`;
  const pr = $('#v-prompt');
  const applySize = () => { pr.style.fontSize = $('#v-size').value + 'px'; };
  applySize();
  $('#v-size').oninput = () => { p.prompterSize = +$('#v-size').value; applySize(); saveProject(); };
  $('#v-speed').oninput = () => { p.prompterSpeed = +$('#v-speed').value; saveProject(); };
  let scrolling = false, raf = null, last = 0;
  const tick = t => { if (scrolling) { pr.scrollTop += ((t - last) / 1000) * (+$('#v-speed').value); } last = t; raf = requestAnimationFrame(tick); };
  raf = requestAnimationFrame(tick);
  const stopTick = () => cancelAnimationFrame(raf);
  window.addEventListener('keydown', function sp(e) { if (S.stage !== 'voice') { window.removeEventListener('keydown', sp); stopTick(); return; } if (e.code === 'Space' && e.target === document.body) { e.preventDefault(); if (!rec) scrolling = !scrolling; } });
  let rec = null, chunks = [], t0 = 0, timer = null;
  $('#v-rec').onclick = async () => {
    if (rec) { rec.stop(); return; }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: $('#v-dev').value || undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, sampleRate: 48000 } });
    rec = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 192000 });
    chunks = []; rec.ondataavailable = e => chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach(t => t.stop()); clearInterval(timer); scrolling = false; pr.classList.remove('rec');
      const buf = await new Blob(chunks, { type: 'audio/webm' }).arrayBuffer();
      const f = await call('voice:save', S.dir, new Uint8Array(buf), 'webm');
      rec = null; toast('Saved ' + base(f)); render();
    };
    rec.start(1000); t0 = Date.now(); scrolling = true; pr.classList.add('rec');
    $('#v-rec').textContent = '■ Stop'; timer = setInterval(() => { $('#v-time').textContent = clock((Date.now() - t0) / 1000); }, 500);
  };
  $$('[data-vplay]', el).forEach(b => { b.onclick = () => { const a = $('#v-audio'); a.src = api.fileUrl(b.dataset.vplay); a.play(); }; });
  $$('[data-vuse]', el).forEach(b => { b.onclick = () => { p.timeline.voice.push({ id: uid(), src: rel(b.dataset.vuse), start: 0, volume: 1 }); saveProject(); render(); }; });
  $$('[data-vstart]', el).forEach(i => { i.onchange = () => { p.timeline.voice[+i.dataset.vstart].start = +i.value; saveProject(); }; });
  $$('[data-vdel]', el).forEach(b => { b.onclick = () => { p.timeline.voice.splice(+b.dataset.vdel, 1); saveProject(); render(); }; });
  $('#v-imp').onclick = async () => { const f = await call('dialog:files', 'Voiceover audio', ['audio']); if (f.length) { await call('project:importAssets', S.dir, 'voiceover', f); render(); } };
};
