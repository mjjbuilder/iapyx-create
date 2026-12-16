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
    <div class="card"><label class="block">Working title<input id="t-title" data-p="workingTitle" data-suggest placeholder="${esc(p.name)}"></label>
      <div class="row" style="margin-top:10px"><button id="t-brain">Brainstorm 10 titles</button><button class="ghost" id="t-thumbideas">Thumbnail ideas</button>${backendNote('write')}</div>
      <div class="ai-out" id="t-out" style="margin-top:10px;display:none"></div>
      <div class="row" style="margin-top:6px"><button class="ghost tiny" id="t-keep" style="display:none">Add these to the brief</button></div></div>
    <div class="card"><h3>Brief</h3><p class="small muted">What the video is, who it's for, title and thumbnail ideas, music references. The assistant reads this.</p>${docEditor('brief.md', 14)}</div>
  </div><div>
    ${thumbEditorHtml()}
    <div class="thumbs">${thumbs.filter(t => t.kind === 'image').map(t => `<div class="thumb ${abs(p.thumbnail) === t.path ? 'sel' : ''}" data-th="${esc(t.path)}"><img src="${api.fileUrl(t.path)}"><div class="cap">${esc(t.name)}</div></div>`).join('')}</div>
  </div></div>`;
  bind(el);
  bindDocs(el);
  wireThumbEditor(el);
  const out = $('#t-out');
  $('#t-brain').onclick = async () => { out.style.display = 'block'; await aiWrite('Write 10 YouTube title options for this video. Mix emotional, curiosity and plain-spoken styles. Under 60 characters each. One per line, no numbering.', out); $('#t-keep').style.display = ''; };
  $('#t-thumbideas').onclick = async () => { out.style.display = 'block'; await aiWrite('Give 5 thumbnail concepts for this video. For each: the image idea and a one-line image-generation prompt. Keep them honest to the story.', out); $('#t-keep').style.display = ''; };
  $('#t-keep').onclick = () => { saveDoc('brief.md', (S.docs['brief.md'] || '') + '\n\n' + out.textContent); render(); };
  $('#t-gen').onclick = async () => {
    if (!p.thumbPrompt) return toast('Write an image prompt first', true);
    for (let i = 0; i < 2; i++) runJob('ai:generate', [S.dir, 'image', { prompt: p.thumbPrompt, aspect: thumbState().format === 'shorts' ? 9 / 16 : 16 / 9, name: 'thumb' }]).then(() => S.stage === 'title' && render());
    toast('Generating thumbnails…');
  };
  $('#t-imp').onclick = async () => { const f = await call('dialog:files', 'Thumbnail images', ['image']); if (f.length) { await call('project:importAssets', S.dir, 'thumbnails', f); render(); } };
  $$('[data-th]', el).forEach(t => { t.onclick = () => { p.thumbnail = rel(t.dataset.th); Object.assign(thumbState(), { zoom: 1, x: 0, y: 0 }); saveProject(); render(); }; });
};

// ---------- 2. Music ----------
// The music model reads the caption as a list of things that ARE in the song: "no drums" makes
// drums more likely. So for a beatless track, drop every rhythm word and describe it positively.
const RHYTHM_WORDS = /\b(no |without )?(drums?|drum kit|percussion|percussive|beats?|beat-driven|hip[- ]?hop|boom[- ]?bap|trap|808s?|kick|snare|hi-?hats?|groove|groovy|lo-?fi( hip[- ]?hop)?( production( style)?)?|chillhop|rhythm section|breakbeat|dance)\b/gi;
// Analyze a reference and store the result on whatever the project looks like by then
// (the project can be reloaded while the analysis runs, so look it up by file, not index).
async function listenTo(src) {
  const a = await runJob('ai:analyzeMusic', [abs(src)]);
  const p = S.project, r = (p.refAudio || []).find(x => x.src === src);
  if (!r) return a;
  r.analysis = a;
  if (a.bpm && !p.musicBpm && !p.musicNoDrums) p.musicBpm = a.bpm;
  if (a.keyscale && !p.musicKey) p.musicKey = a.keyscale;
  saveProject();
  return a;
}
function musicCaption(prompt, noDrums) {
  if (!noDrums) return prompt;
  const kept = prompt.split(',').map(t => t.replace(RHYTHM_WORDS, '').replace(/\s+/g, ' ').trim()).filter(t => t && !/^(style|production)$/i.test(t));
  return [...kept, 'beatless', 'rubato', 'free time', 'ambient', 'cinematic film score', 'intimate'].join(', ');
}
// ---- playlist display: newest first, grouped by the batch that made them ----
function timeLabel(ms) { if (!ms) return 'unknown time'; return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
function whenLabel(ms) {
  if (!ms) return 'earlier';
  const d = new Date(ms), now = new Date(), day = 864e5;
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayPart = ms >= startToday ? 'Today' : ms >= startToday - day ? 'Yesterday' : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${dayPart}, ${timeLabel(ms)}`;
}
function trackTitle(t, k, n) { return t.label || (t.title && !/^track_[a-z0-9]+(_\d+)?(\.\w+)?$/i.test(t.title) ? t.title : n > 1 ? `Track ${k} of ${n}` : 'Track'); }
// Tracks made together (same batch, or same prompt within a few minutes) share a header.
function playlistGroups(list) {
  const out = [];
  list.map((t, i) => i).sort((a, b) => (list[b].created || 0) - (list[a].created || 0)).forEach(i => {
    const t = list[i], g = out[out.length - 1];
    const same = g && (t.batch ? g.batch === t.batch : !g.batch && (g.prompt || '') === (t.prompt || '') && Math.abs((g.oldest || 0) - (t.created || 0)) < 5 * 60e3);
    if (same) { g.items.push(i); g.oldest = t.created || g.oldest; return; }
    out.push({ label: t.batchLabel || (t.prompt ? 'Generated' : 'Imported'), batch: t.batch, prompt: t.prompt, created: t.created, oldest: t.created, items: [i] });
  });
  // inside a group, play order: 1 of n first
  for (const g of out) g.items.reverse();
  return out;
}
function upsertTrack(list, t) {
  const old = list.find(x => abs(x.src) === abs(t.src));
  if (old) Object.assign(old, t, { rating: old.rating || 0 }); else list.push(t);
}
function scriptWords() { return (S.docs['script.md'] || '').replace(/[#>*_\-\[\]]/g, ' ').split(/\s+/).filter(Boolean).length; }
function scriptHash() { let h = 0; for (const c of (S.docs['script.md'] || '').trim()) h = (h * 31 + c.charCodeAt(0)) | 0; return h; }
VIEWS.music = async el => {
  const p = S.project;
  p.references = p.references || []; p.playlist = p.playlist || []; p.refAudio = p.refAudio || [];
  if (p.musicNoDrums === undefined) p.musicNoDrums = true;
  if (!p.refMode) p.refMode = 'style';
  if (p.refStrength == null) p.refStrength = 0.3;
  const files = await call('project:assets', S.dir, 'music');
  // anything in assets/music that isn't on the playlist yet (e.g. imported by hand)
  for (const f of files) if (f.kind === 'audio' && !p.playlist.some(t => abs(t.src) === f.path)) p.playlist.push({ src: rel(f.path), title: f.name, rating: 0, created: f.mtime });
  // older entries have no time: use the file's
  for (const t of p.playlist) if (!t.created) { const f = files.find(x => x.path === abs(t.src)); if (f) t.created = f.mtime; }
  setPlaylist(p.playlist);
  const cfg = S.settings.ai.music;
  el.innerHTML = head('Music', 'The soundtrack follows your script. All generated music is royalty-free.') + `
  <div class="card"><div class="row"><div style="flex:1"><h3 style="margin:0">Score my script</h3>
    <p class="small muted" style="margin:4px 0 0">${scriptWords() < 50 ? 'Write the script in stage 2 first. Music then matches its mood and length.' : S.scoring ? 'Reading your script and writing the music prompt…' : p.musicScriptHash === scriptHash() ? `Matched to the current script (${scriptWords()} words, about ${clock(scriptWords() / 150 * 60)}). Tracks appear in the playlist as they finish.` : 'Your script changed since the last score.'}</p></div>
    <button id="m-score" ${S.scoring || scriptWords() < 50 ? 'disabled' : ''}>${S.scoring ? 'Scoring…' : p.musicScriptHash ? 'Score it again' : 'Score my script'}</button></div></div>
  <div class="cols"><div>
    <div class="card"><h3>Reference songs</h3><p class="small muted">Paste a YouTube or Spotify link (or add an audio file) of a song with the feeling you want. <b>Listen</b> has the music model hear it and describe its style, tempo and key. Pick one to guide generation. Files are copied into this project; your originals aren't touched.</p>
      <div class="list">${p.refAudio.map((r, i) => `<div class="item" style="align-items:flex-start"><input type="radio" name="refuse" data-refuse="${i}" ${p.refUse === i ? 'checked' : ''} title="Guide generation with this song" style="margin-top:4px">
        <span class="grow">${esc(base(r.src))}${r.analysis ? `<div class="small muted">${esc(r.analysis.prompt || '')}${r.analysis.bpm ? ' · ' + r.analysis.bpm + ' bpm' : ''}${r.analysis.keyscale ? ' · ' + esc(r.analysis.keyscale) : ''}${r.analysis.timesignature ? ' · ' + esc(r.analysis.timesignature) + '/4' : ''}</div>` : '<div class="small muted">Not listened to yet</div>'}</span>
        <button class="ghost tiny" data-refplay="${i}">▶</button><button class="ghost tiny" data-listen="${i}">Listen</button><button class="ghost tiny" data-delaud="${i}">Remove</button></div>`).join('')}</div>
      <div class="row"><button class="ghost" id="m-addaud">Add audio file</button><button class="ghost" id="m-rec" title="Hum, whistle or play the melody you want. It stays yours, so the result stays royalty-free.">● Record a tune</button>${p.refUse != null && p.refAudio[p.refUse] ? '<button class="ghost tiny" id="m-noref">Don\'t use a reference</button>' : ''}</div>
      <div class="row" style="margin-top:10px"><input id="m-ref" placeholder="Paste a YouTube or Spotify song link" style="flex:2"><button id="m-addref">Get song</button></div>
      <p class="small muted" style="margin-top:6px">References guide the style. For Rework, use your own recordings or openly licensed songs so the result stays royalty-free. Getting audio from YouTube or Spotify may be against their terms.</p>
      ${p.references.length ? `<p class="small muted" style="margin-top:10px">Links you added earlier:</p><div class="list">${p.references.map((r, i) => `<div class="item"><span class="grow"><a href="#" data-ext="${esc(r.url)}">${esc(r.url)}</a> <span class="muted">${esc(r.note || '')}</span></span><button class="ghost tiny" data-getref="${i}">Get song</button><button class="ghost tiny" data-delref="${i}">Remove</button></div>`).join('')}</div>` : ''}
      <div class="row" style="margin-top:8px"><button class="ghost" id="m-toprompt">Write the prompt from my script + references</button>${backendNote('write')}</div></div>
    <div class="card"><h3>Generate</h3>
      <label class="block">Style prompt (genre, instruments, mood, tempo)<textarea data-p="musicPrompt" rows="3" data-suggest placeholder="cinematic ambient piano, soft strings, warm analog pads, slow 70 bpm, hopeful, emotional build"></textarea></label>
      <label class="block" style="margin-top:8px">Lyrics (leave empty for instrumental)<textarea data-p="musicLyrics" rows="3" placeholder="[verse]&#10;…"></textarea></label>
      <div class="row" style="margin-top:8px"><label><input type="checkbox" data-p="musicNoDrums"> No drums or beat</label><label>BPM <input type="number" data-p="musicBpm" style="width:70px" placeholder="auto"></label><label>Key <input data-p="musicKey" style="width:90px" placeholder="auto"></label></div>
      ${p.refUse != null && p.refAudio[p.refUse] ? `<div class="row" style="margin-top:8px"><span class="small">Reference: <b>${esc(base(p.refAudio[p.refUse].src))}</b></span>
        <select data-p="refMode"><option value="style">Match its sound (new music)</option><option value="cover">Rework the song itself</option></select>
        <label>How close <input type="range" min="0.05" max="1" step="0.05" data-p="refStrength" style="width:110px"></label></div>
        ${p.refMode === 'cover' ? '<p class="small warn" style="margin-top:6px">Reworking keeps the original melody and structure. If the song isn\'t yours, the result isn\'t royalty-free and YouTube Content ID can claim the video.</p>' : ''}` : ''}
      <div class="row" style="margin-top:8px"><label>Seconds <input type="number" data-p="musicSeconds" style="width:80px" data-suggest placeholder="120"></label><label>Variations <input type="number" id="m-n" value="2" min="1" max="6" style="width:60px"></label>
      <button id="m-gen">Generate</button><button class="ghost" id="m-imp">Import track</button>${backendNote('music')}</div>
      <p class="small muted" style="margin-top:8px">${cfg.backend === 'local' ? 'ACE-Step is Apache 2.0: you own what it makes and can monetize it.' : 'ElevenLabs Music is cleared for commercial use on paid plans.'} Imported tracks are your responsibility to license.</p></div>
  </div><div>
    <div class="card"><h3>Playlist</h3><p class="small muted">Plays in the bar at the bottom on every page. Star the ones that fit, then add them to the video.</p>
    ${playlistGroups(p.playlist).map(g => `<div class="small muted" style="margin:12px 0 4px;text-transform:uppercase;letter-spacing:.04em">${esc(g.label)} · ${esc(whenLabel(g.created))}</div>
    <div class="list">${g.items.map((i, gi) => { const t = p.playlist[i]; return `<div class="item ${S.nowPlaying === t.src ? 'sel' : ''}"><button class="ghost tiny" data-play="${i}">▶</button><span class="grow" style="min-width:0;white-space:normal" title="${esc(t.prompt || '')}"><a href="#" data-rename="${i}" title="Click to rename" style="color:inherit;text-decoration:none;font-weight:600">${esc(trackTitle(t, gi + 1, g.items.length))}</a>
      <div class="small muted">${esc(timeLabel(t.created))}${t.seconds ? ' · ' + clock(t.seconds) : ''}${t.reference ? ' · ref: ' + esc(t.reference) : ''}</div>
      ${t.prompt ? `<div class="small muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.prompt)}</div>` : ''}
      <div class="row" style="margin-top:4px;gap:6px">${[1, 2, 3].map(n => `<span class="star ${t.rating >= n ? 'on' : ''}" data-rate="${i}:${n}">★</span>`).join('')}
      <button class="ghost tiny" data-use="${i}">Use in video</button></div></span></div>`; }).join('')}</div>`).join('') || '<p class="muted">Nothing yet.</p>'}</div>
  </div></div>`;
  bind(el, inp => { if (inp.dataset.p === 'refMode') render(); });
  // Fill in lengths we don't know yet (older tracks, imports), then redraw once.
  const unknown = p.playlist.filter(t => !t.seconds && !t.noLength);
  if (unknown.length) Promise.all(unknown.map(t => call('media:probe', abs(t.src)).then(m => { if (m && m.duration) t.seconds = Math.round(m.duration); else t.noLength = true; }).catch(() => { t.noLength = true; })))
    .then(() => { saveProject(); if (S.stage === 'music') render(); });
  $$('[data-ext]', el).forEach(a => { a.onclick = e => { e.preventDefault(); call('shell:external', a.dataset.ext); }; });
  const getSong = async (url, btn) => {
    if (!url) return;
    if (!/^https?:\/\/(www\.|m\.|music\.)?(youtube\.com|youtu\.be|open\.spotify\.com)\//i.test(url)) return toast('Paste a YouTube or Spotify song link', true);
    btn.disabled = true; btn.textContent = 'Getting…';
    try {
      const f = await runJob('music:fromLink', [S.dir, url]);
      const r = { src: rel(f), url };
      p.refAudio.push(r); p.refUse = p.refAudio.length - 1; saveProject();
      toast(`Got ${base(f)}. Listening to it…`);
      if (S.stage === 'music') render();
      await listenTo(r.src);
    } finally { if (S.stage === 'music') render(); }
  };
  $('#m-addref').onclick = () => getSong($('#m-ref').value.trim(), $('#m-addref'));
  $('#m-ref').onkeydown = e => { if (e.key === 'Enter') getSong($('#m-ref').value.trim(), $('#m-addref')); };
  $$('[data-getref]', el).forEach(b => { b.onclick = () => getSong(p.references[+b.dataset.getref].url, b); });
  $$('[data-delref]', el).forEach(b => { b.onclick = () => { p.references.splice(+b.dataset.delref, 1); saveProject(); render(); }; });
  $('#m-addaud').onclick = async () => {
    const f = await call('dialog:files', 'Reference songs', ['audio']); if (!f.length) return;
    const copied = await call('project:importAssets', S.dir, 'music-references', f);
    for (const c of copied) p.refAudio.push({ src: rel(c) });
    if (p.refUse == null) p.refUse = p.refAudio.length - copied.length;
    saveProject(); render();
  };
  $('#m-rec').onclick = async () => {
    if (S.tuneRec) { S.tuneRec.stop(); return; }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const rec = S.tuneRec = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 192000 });
    const chunks = []; rec.ondataavailable = e => chunks.push(e.data);
    rec.onstop = async () => {
      stream.getTracks().forEach(t => t.stop()); S.tuneRec = null;
      const f = await call('tune:save', S.dir, new Uint8Array(await new Blob(chunks, { type: 'audio/webm' }).arrayBuffer()));
      p.refAudio.push({ src: rel(f) }); p.refUse = p.refAudio.length - 1; p.refMode = 'cover'; if (p.refStrength < 0.5) p.refStrength = 0.6;
      saveProject(); toast('Saved your tune. It is set to guide the next track (Rework mode).'); if (S.stage === 'music') render();
    };
    rec.start(500); $('#m-rec').textContent = '■ Stop recording';
  };
  if ($('#m-noref')) $('#m-noref').onclick = () => { p.refUse = null; saveProject(); render(); };
  $$('[data-refuse]', el).forEach(r => { r.onchange = () => { p.refUse = +r.dataset.refuse; saveProject(); render(); }; });
  $$('[data-refplay]', el).forEach(b => { b.onclick = () => playFile(abs(p.refAudio[+b.dataset.refplay].src)); });
  $$('[data-delaud]', el).forEach(b => { b.onclick = () => { const i = +b.dataset.delaud; p.refAudio.splice(i, 1); if (p.refUse === i) p.refUse = null; else if (p.refUse > i) p.refUse--; saveProject(); render(); }; });
  $$('[data-listen]', el).forEach(b => { b.onclick = async () => {
    b.disabled = true; b.textContent = 'Listening…';
    try { await listenTo(p.refAudio[+b.dataset.listen].src); } finally { if (S.stage === 'music') render(); }
  }; });
  const writePrompt = async () => {
    const refs = p.references.map(r => `- ${r.url}${r.note ? ' (' + r.note + ')' : ''}`).join('\n');
    const heard = p.refAudio.filter(r => r.analysis).map(r => `- ${base(r.src)}: ${r.analysis.prompt}${r.analysis.bpm ? ', ' + r.analysis.bpm + ' bpm' : ''}${r.analysis.keyscale ? ', ' + r.analysis.keyscale : ''}`).join('\n');
    const t = await aiWrite(`Write the soundtrack prompt for this video. Base it on what the script is about and how it should feel (read the script and brief), and on the reference songs.
Reference songs, as described by a music model that listened to them:
${heard || '(none listened to yet)'}
Links the creator noted:
${refs || '(none)'}
${p.musicNoDrums ? 'The creator wants a beatless track. Do NOT mention drums, beats, percussion, lo-fi, hip-hop or rhythm at all, not even to exclude them: the music model adds whatever words it sees. Describe only the instruments and textures that ARE in the music.\n' : ''}
Write ONE specific music-generation prompt as comma-separated tags: instruments, mood and how it builds, tempo in bpm, texture and production. Be specific to this story, not generic. Do not name artists or songs. Output only the prompt.`, null);
    p.musicPrompt = t.replace(/^["'`]+|["'`]+$/g, '').split('\n')[0]; saveProject();
  };
  $('#m-toprompt').onclick = async () => { await writePrompt(); render(); };
  const generate = (n, batchLabel = 'Generated') => {
    const batch = 'b' + Date.now().toString(36), seconds = +p.musicSeconds || 120;
    if (!p.musicPrompt) return toast('Write a style prompt first', true);
    toast(`Generating ${n} track${n > 1 ? 's' : ''}…`);
    for (let i = 0; i < n; i++) {
      const ref = p.refUse != null && p.refAudio[p.refUse] ? { file: abs(p.refAudio[p.refUse].src), mode: p.refMode, strength: +p.refStrength } : null;
      const prompt = musicCaption(p.musicPrompt, p.musicNoDrums);
      runJob('ai:generate', [S.dir, 'music', { prompt, lyrics: p.musicLyrics || (p.musicNoDrums ? '[Intro - sparse, soft]\n\n[Main Theme - gentle, emotional]\n\n[Swell - fuller, cinematic]\n\n[Outro - quiet, fade out]' : ''), instrumental: !p.musicLyrics, seconds: +p.musicSeconds || 120, name: 'track', bpm: +p.musicBpm || null, keyscale: p.musicKey || '', beatless: !!p.musicNoDrums, reference: ref }]).then(r => {
        const cur = S.project; cur.playlist = cur.playlist || [];
        for (const f of r.files.filter(f => /\.(mp3|wav|flac|ogg|opus|m4a)$/i.test(f))) upsertTrack(cur.playlist, { src: rel(f), title: base(f), label: `${batchLabel === 'Scored from script' ? 'Script score' : 'Variation'} ${i + 1} of ${n}`, batch, batchLabel, seconds, prompt, reference: ref ? base(ref.file) + ' (' + ref.mode + ' ' + ref.strength + ')' : '', rating: 0, created: Date.now() });
        saveProject(); if (S.stage === 'music') render();
      });
    }
  };
  $('#m-gen').onclick = () => generate(Math.max(1, Math.min(6, +$('#m-n').value || 1)));

  // Score the script: the writing model reads the script (and brief, and any references it
  // heard), writes the music prompt, sets the length to the script's spoken length, and
  // generates. Runs by itself when the script has changed since the last time.
  const scoreScript = async () => {
    if (scriptWords() < 50) return toast('Write the script first (stage 2), then the music follows it.', true);
    S.scoring = true; render();
    try {
      await writePrompt();
      p.musicSeconds = Math.round(Math.min(S.settings.ai.music.model.includes('/') ? 380 : 600, scriptWords() / 150 * 60 + 15));
      p.musicScriptHash = scriptHash();
      saveProject();
      generate(2, 'Scored from script');
    } finally { S.scoring = false; if (S.stage === 'music') render(); }
  };
  $('#m-score').onclick = scoreScript;
  if (!S.scoring && scriptWords() >= 50 && p.musicScriptHash !== scriptHash() && !Object.values(S.jobs).some(j => /gen-music|write/.test(j.kind || ''))) { S.scoreTried = S.scoreTried || {}; if (!S.scoreTried[scriptHash()]) { S.scoreTried[scriptHash()] = true; setTimeout(() => scoreScript().catch(() => {}), 0); } }
  $('#m-imp').onclick = async () => { const f = await call('dialog:files', 'Music you have a license for', ['audio']); if (f.length) { await call('project:importAssets', S.dir, 'music', f); render(); } };
  $$('[data-play]', el).forEach(b => { b.onclick = () => { playAt(+b.dataset.play); S.nowPlaying = p.playlist[+b.dataset.play].src; render(); }; });
  $$('[data-rename]', el).forEach(a => { a.onclick = async e => {
    e.preventDefault();
    const t = p.playlist[+a.dataset.rename];
    const name = await ask('Name this track', 'e.g. Soft piano, keep for the ending', trackTitle(t));
    if (name && name.trim()) { t.label = name.trim(); saveProject(); render(); }
  }; });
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
  el.innerHTML = head('Script', 'Write the story first; the music in the next stage follows it. Read time is at a natural 150 words a minute.') + `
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
