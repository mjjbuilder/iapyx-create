/* Thumbnail editor: drag to move the image, scroll or slide to zoom, drag the text,
   then export at YouTube's recommended size. What you see is drawn with the same
   code that draws the export, so they match.

   YouTube (support.google.com/youtube/answer/72431, checked Dec 2026):
   video thumbnails 3840x2160 recommended, 16:9, min 640 wide; Shorts 2160x3840, 9:16;
   JPG or PNG; max 50 MB. */

const THUMB_FORMATS = {
  video: { label: 'YouTube video (16:9)', w: 3840, h: 2160 },
  shorts: { label: 'YouTube Shorts (9:16)', w: 2160, h: 3840 }
};

function thumbState() {
  const p = S.project;
  p.thumbEdit = { zoom: 1, x: 0, y: 0, tx: 0.05, ty: 0.62, tsize: 0.13, color: '#ffffff', format: 'video', ...(p.thumbEdit || {}) };
  return p.thumbEdit;
}

// Same drawing for preview and export. W,H = canvas size in pixels.
function drawThumb(ctx, W, H, img, e, text, { guides = false } = {}) {
  ctx.fillStyle = '#0a0c0e'; ctx.fillRect(0, 0, W, H);
  if (img) {
    const s = Math.max(W / img.naturalWidth, H / img.naturalHeight) * e.zoom; // "cover", then zoom
    const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
    const cx = W / 2 + e.x * W, cy = H / 2 + e.y * H;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
  }
  const box = textBox(ctx, W, H, e, text);
  if (text) {
    const px = e.tsize * H;
    ctx.font = `700 ${px}px "Space Grotesk"`;
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    thumbLines(ctx, W, e, text).forEach((line, i) => {
      const y = e.ty * H + i * px * 1.05;
      ctx.lineWidth = px * 0.14; ctx.strokeStyle = 'rgba(0,0,0,.85)'; ctx.strokeText(line, e.tx * W, y);
      ctx.fillStyle = e.color || '#ffffff'; ctx.fillText(line, e.tx * W, y);
    });
  }
  if (guides) {
    // YouTube puts the video length in the bottom-right corner: keep text out of it.
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    const bw = W * 0.12, bh = H * 0.09;
    ctx.fillRect(W - bw - W * 0.015, H - bh - H * 0.03, bw, bh);
    ctx.fillStyle = '#fff'; ctx.font = `600 ${bh * 0.55}px Inter`; ctx.textBaseline = 'middle';
    ctx.fillText('12:34', W - bw - W * 0.015 + bw * 0.18, H - bh / 2 - H * 0.03);
    if (box && S.thumbDragText) { ctx.strokeStyle = '#6992bf'; ctx.lineWidth = 2; ctx.strokeRect(box.x, box.y, box.w, box.h); }
  }
}

// Wrap each line so the text stays inside the frame (from its left edge to 95% of the width).
function thumbLines(ctx, W, e, text) {
  const max = Math.max(W * 0.2, W * (0.95 - e.tx));
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const t = line ? line + ' ' + word : word;
      if (line && ctx.measureText(t).width > max) { out.push(line); line = word; } else line = t;
    }
    out.push(line);
  }
  return out;
}

function textBox(ctx, W, H, e, text) {
  if (!text) return null;
  const px = e.tsize * H;
  ctx.font = `700 ${px}px "Space Grotesk"`;
  const lines = thumbLines(ctx, W, e, text);
  const w = Math.max(...lines.map(l => ctx.measureText(l).width));
  return { x: e.tx * W, y: e.ty * H, w, h: lines.length * px * 1.05 };
}

// Images are loaded as blobs (not file:// URLs) so the canvas can be exported.
const thumbImgCache = {};
async function loadThumbImage(file) {
  if (!file) return null;
  if (thumbImgCache[file]) return thumbImgCache[file];
  const bytes = await call('file:read', file);
  const url = URL.createObjectURL(new Blob([bytes]));
  const img = new Image();
  img.src = url;
  await img.decode();
  return (thumbImgCache[file] = img);
}

function thumbEditorHtml() {
  const p = S.project, e = thumbState();
  return `<div class="card"><div class="row"><h3 style="margin:0">Thumbnail</h3><span style="flex:1"></span>
      <select id="th-format">${Object.entries(THUMB_FORMATS).map(([k, f]) => `<option value="${k}" ${e.format === k ? 'selected' : ''}>${f.label}</option>`).join('')}</select></div>
    <div style="margin-top:10px;${e.format === 'shorts' ? 'max-width:260px;margin-left:auto;margin-right:auto' : ''}">
      <canvas id="th-canvas" style="width:100%;aspect-ratio:${e.format === 'shorts' ? '9/16' : '16/9'};border-radius:10px;cursor:grab;display:block;touch-action:none"></canvas></div>
    <p class="small muted" style="margin:6px 0 0">${p.thumbnail ? 'Drag the picture to move it, scroll to zoom. Drag the words to place them. The dark box is where YouTube shows the video length.' : 'Pick or generate an image below.'}</p>
    <div class="row" style="margin-top:8px"><label>Zoom <input type="range" id="th-zoom" min="1" max="4" step="0.01" value="${e.zoom}" style="width:140px"></label>
      <button class="ghost tiny" id="th-reset">Reset</button><label>Text size <input type="range" id="th-tsize" min="0.04" max="0.3" step="0.005" value="${e.tsize}" style="width:110px"></label>
      <input type="color" id="th-color" value="${esc(e.color)}" title="Text color"></div>
    <label class="block" style="margin-top:8px">Text on thumbnail (Enter for a new line)<textarea id="th-text" rows="2">${esc(p.thumbText ?? (p.workingTitle || p.name))}</textarea></label>
    <div class="row" style="margin-top:10px"><button id="th-export" ${p.thumbnail ? '' : 'disabled'}>Export for YouTube</button><span class="small muted" id="th-exp-note">${THUMB_FORMATS[e.format].w}×${THUMB_FORMATS[e.format].h} JPG, YouTube's recommended size</span></div>
    <hr>
    <label class="block">Image prompt<textarea id="t-prompt" rows="3" data-p="thumbPrompt" placeholder="e.g. cinematic portrait of a father and son silhouetted at sunset, warm light, emotional, space for text on the left"></textarea></label>
    <div class="row" style="margin-top:8px"><button id="t-gen">Generate 2</button><button class="ghost" id="t-imp">Import image</button>${backendNote('image')}</div></div>`;
}

async function wireThumbEditor(el) {
  const p = S.project, e = thumbState();
  const cv = $('#th-canvas', el);
  const ctx = cv.getContext('2d');
  await document.fonts.load('700 40px "Space Grotesk"').catch(() => {});
  const img = await loadThumbImage(p.thumbnail ? abs(p.thumbnail) : null).catch(() => null);
  const text = () => p.thumbText ?? (p.workingTitle || p.name);
  const draw = () => {
    const r = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
    drawThumb(ctx, cv.width, cv.height, img, e, text(), { guides: true });
  };
  draw();
  new ResizeObserver(draw).observe(cv);

  // drag: text if the pointer starts on it, otherwise the image
  let drag = null;
  cv.addEventListener('pointerdown', ev => {
    const r = cv.getBoundingClientRect();
    const px = (ev.clientX - r.left) / r.width, py = (ev.clientY - r.top) / r.height;
    const b = textBox(ctx, cv.width, cv.height, e, text());
    const onText = b && px * cv.width >= b.x && px * cv.width <= b.x + b.w && py * cv.height >= b.y && py * cv.height <= b.y + b.h;
    drag = { onText, sx: ev.clientX, sy: ev.clientY, x: e.x, y: e.y, tx: e.tx, ty: e.ty, w: r.width, h: r.height };
    S.thumbDragText = onText; cv.setPointerCapture(ev.pointerId); cv.style.cursor = 'grabbing';
  });
  cv.addEventListener('pointermove', ev => {
    if (!drag) return;
    const dx = (ev.clientX - drag.sx) / drag.w, dy = (ev.clientY - drag.sy) / drag.h;
    if (drag.onText) { e.tx = drag.tx + dx; e.ty = drag.ty + dy; } else { e.x = drag.x + dx; e.y = drag.y + dy; }
    draw();
  });
  const end = () => { if (drag) { drag = null; S.thumbDragText = false; cv.style.cursor = 'grab'; draw(); saveProject(); } };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  cv.addEventListener('wheel', ev => {
    ev.preventDefault();
    e.zoom = Math.min(4, Math.max(1, e.zoom * (ev.deltaY < 0 ? 1.06 : 1 / 1.06)));
    $('#th-zoom', el).value = e.zoom; draw(); saveProject();
  }, { passive: false });

  $('#th-zoom', el).oninput = ev => { e.zoom = +ev.target.value; draw(); saveProject(); };
  $('#th-tsize', el).oninput = ev => { e.tsize = +ev.target.value; draw(); saveProject(); };
  $('#th-color', el).oninput = ev => { e.color = ev.target.value; draw(); saveProject(); };
  $('#th-text', el).oninput = ev => { p.thumbText = ev.target.value; draw(); saveProject(); };
  $('#th-reset', el).onclick = () => { Object.assign(e, { zoom: 1, x: 0, y: 0 }); $('#th-zoom', el).value = 1; draw(); saveProject(); };
  $('#th-format', el).onchange = ev => { e.format = ev.target.value; saveProject(); render(); };

  $('#th-export', el).onclick = async () => {
    const f = THUMB_FORMATS[e.format];
    const out = document.createElement('canvas');
    out.width = f.w; out.height = f.h;
    drawThumb(out.getContext('2d'), f.w, f.h, img, e, text());
    const blob = await new Promise(res => out.toBlob(res, 'image/jpeg', 0.92));
    const file = await call('thumb:save', S.dir, new Uint8Array(await blob.arrayBuffer()), `thumbnail_${e.format === 'shorts' ? 'shorts' : 'youtube'}_${f.w}x${f.h}.jpg`);
    toast(`Saved ${base(file)} (${(blob.size / 1e6).toFixed(1)} MB). Upload it in YouTube Studio.`);
    call('shell:show', file);
  };
}
