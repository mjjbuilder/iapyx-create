/* Thumbnail framing: drag to move the image, scroll or slide to zoom, then export at
   YouTube's recommended size. No text tools on purpose: add text in your design app.
   What you see is drawn with the same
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
  p.thumbEdit = { zoom: 1, x: 0, y: 0, format: 'video', ...(p.thumbEdit || {}) };
  return p.thumbEdit;
}

// Same drawing for preview and export. W,H = canvas size in pixels.
function drawThumb(ctx, W, H, img, e, { guides = false } = {}) {
  ctx.fillStyle = '#0a0c0e'; ctx.fillRect(0, 0, W, H);
  if (img) {
    const s = Math.max(W / img.naturalWidth, H / img.naturalHeight) * e.zoom; // "cover", then zoom
    const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
    const cx = W / 2 + e.x * W, cy = H / 2 + e.y * H;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, cx - dw / 2, cy - dh / 2, dw, dh);
  }
  if (guides) {
    // YouTube puts the video length in the bottom-right corner.
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    const bw = W * 0.12, bh = H * 0.09;
    ctx.fillRect(W - bw - W * 0.015, H - bh - H * 0.03, bw, bh);
    ctx.fillStyle = '#fff'; ctx.font = `600 ${bh * 0.55}px Inter`; ctx.textBaseline = 'middle';
    ctx.fillText('12:34', W - bw - W * 0.015 + bw * 0.18, H - bh / 2 - H * 0.03);
  }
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
    <p class="small muted" style="margin:6px 0 0">${p.thumbnail ? 'Drag the picture to move it, scroll to zoom. The dark box is where YouTube shows the video length.' : 'Pick or generate an image below.'}</p>
    <div class="row" style="margin-top:8px"><label>Zoom <input type="range" id="th-zoom" min="1" max="4" step="0.01" value="${e.zoom}" style="width:180px"></label>
      <button class="ghost tiny" id="th-reset">Reset</button></div>
    <div class="row" style="margin-top:10px"><button id="th-export" ${p.thumbnail ? '' : 'disabled'}>Export for YouTube</button><span class="small muted" id="th-exp-note">${THUMB_FORMATS[e.format].w}×${THUMB_FORMATS[e.format].h} JPG, YouTube's recommended size</span></div>
    <hr>
    <label class="block">Image prompt<textarea id="t-prompt" rows="3" data-p="thumbPrompt" placeholder="e.g. cinematic portrait of a father and son silhouetted at sunset, warm light, emotional, space for text on the left"></textarea></label>
    <div class="row" style="margin-top:8px"><button id="t-gen">Generate 2</button><button class="ghost" id="t-imp">Import image</button>${backendNote('image')}</div></div>`;
}

async function wireThumbEditor(el) {
  const p = S.project, e = thumbState();
  const cv = $('#th-canvas', el);
  const ctx = cv.getContext('2d');
  const img = await loadThumbImage(p.thumbnail ? abs(p.thumbnail) : null).catch(() => null);
  const draw = () => {
    const r = cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
    drawThumb(ctx, cv.width, cv.height, img, e, { guides: true });
  };
  draw();
  new ResizeObserver(draw).observe(cv);

  let drag = null;
  cv.addEventListener('pointerdown', ev => {
    const r = cv.getBoundingClientRect();
    drag = { sx: ev.clientX, sy: ev.clientY, x: e.x, y: e.y, w: r.width, h: r.height };
    cv.setPointerCapture(ev.pointerId); cv.style.cursor = 'grabbing';
  });
  cv.addEventListener('pointermove', ev => {
    if (!drag) return;
    const dx = (ev.clientX - drag.sx) / drag.w, dy = (ev.clientY - drag.sy) / drag.h;
    e.x = drag.x + dx; e.y = drag.y + dy;
    draw();
  });
  const end = () => { if (drag) { drag = null; cv.style.cursor = 'grab'; draw(); saveProject(); } };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  cv.addEventListener('wheel', ev => {
    ev.preventDefault();
    e.zoom = Math.min(4, Math.max(1, e.zoom * (ev.deltaY < 0 ? 1.06 : 1 / 1.06)));
    $('#th-zoom', el).value = e.zoom; draw(); saveProject();
  }, { passive: false });

  $('#th-zoom', el).oninput = ev => { e.zoom = +ev.target.value; draw(); saveProject(); };
  $('#th-reset', el).onclick = () => { Object.assign(e, { zoom: 1, x: 0, y: 0 }); $('#th-zoom', el).value = 1; draw(); saveProject(); };
  $('#th-format', el).onchange = ev => { e.format = ev.target.value; saveProject(); render(); };

  $('#th-export', el).onclick = async () => {
    const f = THUMB_FORMATS[e.format];
    const out = document.createElement('canvas');
    out.width = f.w; out.height = f.h;
    drawThumb(out.getContext('2d'), f.w, f.h, img, e);
    const blob = await new Promise(res => out.toBlob(res, 'image/jpeg', 0.92));
    const file = await call('thumb:save', S.dir, new Uint8Array(await blob.arrayBuffer()), `thumbnail_${e.format === 'shorts' ? 'shorts' : 'youtube'}_${f.w}x${f.h}.jpg`);
    toast(`Saved ${base(file)} (${(blob.size / 1e6).toFixed(1)} MB). Upload it in YouTube Studio.`);
    call('shell:show', file);
  };
}
