// Optional cloud providers. Off unless you pick them in Setup and add a key.
const fs = require('fs');
const path = require('path');
const { uniq } = require('./comfyui');

async function download(url, dest) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('Download failed: ' + r.status);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
  return dest;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ElevenLabs Music: POST /v1/music returns the audio file.
async function elevenlabsMusic(key, { prompt, seconds, instrumental, model }, outDir, name) {
  const r = await fetch('https://api.elevenlabs.io/v1/music?output_format=mp3_44100_192', {
    method: 'POST', headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, music_length_ms: Math.round(Math.min(600, Math.max(3, seconds || 60)) * 1000), model_id: model || 'music_v1', force_instrumental: !!instrumental })
  });
  if (!r.ok) throw new Error(`ElevenLabs: ${r.status} ${(await r.text()).slice(0, 300)}`);
  const dest = uniq(path.join(outDir, `${name}.mp3`));
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
  return [dest];
}

// Replicate: any model, "owner/name" (official) or "owner/name:version".
async function replicate(key, model, input, outDir, name, onProgress, isCancelled = () => false) {
  const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'wait=60' };
  const [ref, version] = model.split(':');
  let r = version
    ? await fetch('https://api.replicate.com/v1/predictions', { method: 'POST', headers: H, body: JSON.stringify({ version, input }) })
    : await fetch(`https://api.replicate.com/v1/models/${ref}/predictions`, { method: 'POST', headers: H, body: JSON.stringify({ input }) });
  let p = await r.json();
  if (!r.ok) throw new Error(`Replicate: ${r.status} ${p.detail || JSON.stringify(p)}`);
  while (!['succeeded', 'failed', 'canceled'].includes(p.status)) {
    if (isCancelled()) { await fetch(p.urls.cancel, { method: 'POST', headers: H }); throw new Error('Cancelled'); }
    await sleep(3000);
    p = await (await fetch(p.urls.get, { headers: H })).json();
    if (onProgress) onProgress({ stage: `Replicate: ${p.status}` });
  }
  if (p.status !== 'succeeded') throw new Error('Replicate: ' + (p.error || p.status));
  const urls = [].concat(p.output).filter(u => typeof u === 'string' && u.startsWith('http'));
  const out = [];
  for (const u of urls) out.push(await download(u, uniq(path.join(outDir, `${name}${path.extname(new URL(u).pathname) || '.bin'}`))));
  return out;
}

// Luma Dream Machine video.
async function lumaVideo(key, { prompt, aspect, seconds, model }, outDir, name, onProgress, isCancelled = () => false) {
  const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const ar = aspect >= 1.5 ? '16:9' : aspect <= 0.7 ? '9:16' : '1:1';
  let r = await fetch('https://api.lumalabs.ai/dream-machine/v1/generations', { method: 'POST', headers: H,
    body: JSON.stringify({ prompt, model: model || 'ray-2', aspect_ratio: ar, duration: (seconds || 5) > 5 ? '9s' : '5s', resolution: '720p' }) });
  let g = await r.json();
  if (!r.ok) throw new Error('Luma: ' + JSON.stringify(g).slice(0, 300));
  while (!['completed', 'failed'].includes(g.state)) {
    if (isCancelled()) throw new Error('Cancelled');
    await sleep(4000);
    g = await (await fetch(`https://api.lumalabs.ai/dream-machine/v1/generations/${g.id}`, { headers: H })).json();
    if (onProgress) onProgress({ stage: `Luma: ${g.state}` });
  }
  if (g.state !== 'completed') throw new Error('Luma: ' + (g.failure_reason || 'failed'));
  return [await download(g.assets.video, uniq(path.join(outDir, `${name}.mp4`)))];
}

module.exports = { elevenlabsMusic, replicate, lumaVideo };
