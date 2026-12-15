// Which open model to use for which job, by how much GPU memory you have.
// Everything here runs locally and has a license that lets you use the output in
// monetized videos. Picks are suggestions; you can change each one in Setup.
//
// Local runtimes:
//   - Ollama   (https://ollama.com)            text: script, titles, descriptions, feedback
//   - ComfyUI  (https://www.comfy.org)          music, images, video (workflows you export from its Templates)
//   - faster-whisper (pip)                       transcription for captions and cutting
// Cloud options are listed per task too, off by default.

const TASKS = {
  write: {
    label: 'Writing (script, titles, descriptions, feedback)',
    runtime: 'ollama',
    local: [
      { id: 'qwen3:32b', minVram: 24, note: 'Best local writer that fits a 24-32 GB card. Apache 2.0.' },
      { id: 'qwen3:14b', minVram: 12, note: 'Good quality, fast. Apache 2.0.' },
      { id: 'qwen3:8b', minVram: 6, note: 'For smaller GPUs. Apache 2.0.' },
      { id: 'qwen3:4b', minVram: 0, note: 'Runs on CPU. Apache 2.0.' }
    ],
    cloud: [{ id: 'claude-code', label: 'Claude Code (your Claude subscription, no API key)' }]
  },
  transcribe: {
    label: 'Transcription (captions, cutting on words)',
    runtime: 'whisper',
    local: [
      { id: 'large-v3', minVram: 6, note: 'Most accurate. MIT.' },
      { id: 'medium', minVram: 4, note: 'MIT.' },
      { id: 'small', minVram: 0, note: 'Fine on CPU. MIT.' }
    ],
    cloud: []
  },
  music: {
    label: 'Music (royalty-free soundtrack)',
    runtime: 'comfyui',
    local: [
      { id: 'ace-step', minVram: 8, template: 'ACE-Step', note: 'ACE-Step 3.5B, songs or instrumentals up to 4 min. Apache 2.0: you own the output, no royalties.' }
    ],
    cloud: [{ id: 'elevenlabs-music', label: 'ElevenLabs Music (cleared for commercial use on paid plans)', key: 'elevenlabs' }],
    avoid: 'MusicGen and Stable Audio Open weights carry non-commercial or revenue-capped licenses, so they are not offered for monetized videos.'
  },
  image: {
    label: 'Images (thumbnails, popups, stills for video)',
    runtime: 'comfyui',
    local: [
      { id: 'flux-schnell', minVram: 12, template: 'Flux Schnell', note: 'FLUX.1 [schnell] fp8. Apache 2.0.' },
      { id: 'sdxl', minVram: 8, template: 'SDXL', note: 'SDXL base. OpenRAIL++, commercial use allowed.' }
    ],
    cloud: [{ id: 'replicate-image', label: 'Replicate (any image model)', key: 'replicate' }],
    avoid: 'FLUX.1 [dev] is non-commercial, so it is not suggested.'
  },
  video: {
    label: 'AI video (b-roll, scenes, animating photos)',
    runtime: 'comfyui',
    local: [
      { id: 'wan2.2-a14b', minVram: 30, template: 'Wan 2.2 14B (text or image to video)', fps: 16, note: 'Best quality. Fits a 32 GB card (RTX 5090). Apache 2.0.' },
      { id: 'wan2.2-ti2v-5b', minVram: 12, template: 'Wan 2.2 5B (text/image to video)', fps: 24, note: '720p, 24 fps. Good on a 24 GB card (RTX 3090 Ti). Apache 2.0.' },
      { id: 'ltx-video', minVram: 12, template: 'LTX-Video', fps: 24, note: 'Very fast drafts. LTX open-weights license (free under $10M revenue).' }
    ],
    cloud: [
      { id: 'luma', label: 'Luma Dream Machine', key: 'luma' },
      { id: 'replicate-video', label: 'Replicate (any video model)', key: 'replicate' }
    ]
  }
};

// Pick the best local model per task for the biggest GPU found.
function recommend(vramGb) {
  const out = {};
  for (const [task, t] of Object.entries(TASKS)) {
    const fit = t.local.find(m => vramGb >= m.minVram) || t.local[t.local.length - 1];
    out[task] = { backend: 'local', model: fit.id };
  }
  return out;
}

module.exports = { TASKS, recommend };
