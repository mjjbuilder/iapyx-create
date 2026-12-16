// Which open model to use for which job, by GPU memory. All of these run inside the
// app's own runtime (no other installs) and allow commercial use of what they make.
// Sizes are the one-time download.
const TASKS = {
  write: {
    label: 'Writing (script, titles, descriptions, feedback)',
    local: [
      { id: 'Qwen/Qwen3-14B', name: 'Qwen3 14B', minVram: 30, gb: 29.5, noAuto: true, note: 'Stronger writer for 32 GB cards; a small part runs on the CPU, so a bit slower. Apache 2.0.' },
      { id: 'Qwen/Qwen3-8B', name: 'Qwen3 8B', minVram: 18, gb: 16.4, note: 'Strong writer. Apache 2.0.' },
      { id: 'Qwen/Qwen3-4B', name: 'Qwen3 4B', minVram: 9, gb: 8.1, note: 'Good and fast. Apache 2.0.' },
      { id: 'Qwen/Qwen3-1.7B', name: 'Qwen3 1.7B', minVram: 0, gb: 3.4, note: 'Small, runs on CPU. Apache 2.0.' }
    ],
    cloud: [{ id: 'claude-code', label: 'Claude Code (your Claude subscription, no API key)' }]
  },
  transcribe: {
    label: 'Captions and cutting on words',
    local: [
      { id: 'large-v3', name: 'Whisper large-v3', minVram: 5, gb: 3.1, note: 'Most accurate. MIT.' },
      { id: 'small', name: 'Whisper small', minVram: 0, gb: 0.5, note: 'Fine on CPU. MIT.' }
    ],
    cloud: []
  },
  music: {
    label: 'Music (royalty-free, made fresh for you)',
    local: [
      { id: 'stabilityai/stable-audio-3-medium', name: 'Stable Audio 3 Medium', minVram: 10, gb: 10, noAuto: true, needsHf: true, note: 'Best open model for instrumentals; trained on licensed audio. Free under $1M/yr revenue (Stability Community License). Needs a Hugging Face token.' },
      { id: 'acestep-v15-xl-sft', name: 'ACE-Step 1.5 XL SFT (highest quality)', minVram: 20, gb: 19, noAuto: true, note: 'Most detailed and follows the prompt best; 50 steps, so several times slower than Turbo. MIT.' },
      { id: 'acestep-v15-xl-turbo', name: 'ACE-Step 1.5 XL Turbo', minVram: 20, gb: 19, note: 'Great quality, full songs in seconds. MIT: the music is yours, no royalties.' },
      { id: 'acestep-v15-turbo', name: 'ACE-Step 1.5 Turbo', minVram: 4, gb: 10, note: 'Fast, runs on most GPUs. MIT: the music is yours, no royalties.' }
    ],
    cloud: [{ id: 'elevenlabs-music', label: 'ElevenLabs Music (cleared for commercial use on paid plans)', key: 'elevenlabs' }]
  },
  image: {
    label: 'Images (thumbnails, popups, stills)',
    local: [
      { id: 'Tongyi-MAI/Z-Image-Turbo', name: 'Z-Image Turbo', minVram: 12, gb: 31, note: 'Photoreal, readable text, 9 steps. Apache 2.0.' }
    ],
    cloud: [{ id: 'replicate-image', label: 'Replicate (any image model)', key: 'replicate' }]
  },
  video: {
    label: 'AI video (b-roll, scenes, animating photos)',
    local: [
      { id: 'Wan-AI/Wan2.2-TI2V-5B-Diffusers', name: 'Wan 2.2 5B (720p, 24 fps)', minVram: 16, gb: 25, fps: 24, note: 'Text or photo to video. Apache 2.0. A few minutes per 5 s clip.' }
    ],
    cloud: [
      { id: 'luma', label: 'Luma Dream Machine', key: 'luma' },
      { id: 'replicate-video', label: 'Replicate (any video model)', key: 'replicate' }
    ]
  }
};

function recommend(vramGb) {
  const out = {};
  for (const [task, t] of Object.entries(TASKS)) {
    const fit = t.local.find(m => !m.noAuto && vramGb >= m.minVram) || t.local[t.local.length - 1];
    out[task] = { backend: 'local', model: fit.id };
  }
  return out;
}
const modelInfo = (task, id) => TASKS[task].local.find(m => m.id === id) || {};

module.exports = { TASKS, recommend, modelInfo };
