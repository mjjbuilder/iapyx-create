// Checks that prompts, seeds, length and size get patched into exported ComfyUI workflows.
const assert = require('assert');
const { patch } = require('../src/core/ai/comfyui');

const ace = {
  '14': { class_type: 'TextEncodeAceStepAudio', inputs: { clip: ['40', 1], tags: 'old tags', lyrics: 'old', lyrics_strength: 0.99 } },
  '17': { class_type: 'EmptyAceStepLatentAudio', inputs: { seconds: 120, batch_size: 1 } },
  '44': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['14', 0] } },
  '52': { class_type: 'KSampler', inputs: { seed: 1, steps: 50, positive: ['14', 0], negative: ['44', 0], model: ['51', 0], latent_image: ['17', 0] } }
};
const a = patch(ace, { prompt: 'ambient piano, 70 bpm', seconds: 90, seed: 42 });
assert.strictEqual(a['14'].inputs.tags, 'ambient piano, 70 bpm');
assert.strictEqual(a['14'].inputs.lyrics, '[inst]');
assert.strictEqual(a['17'].inputs.seconds, 90);
assert.strictEqual(a['52'].inputs.seed, 42);

const wan = {
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['38', 0] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['38', 0] } },
  '55': { class_type: 'Wan22ImageToVideoLatent', inputs: { width: 1280, height: 704, length: 121, batch_size: 1, vae: ['39', 0] } },
  '3': { class_type: 'KSampler', inputs: { seed: 5, positive: ['6', 0], negative: ['7', 0], latent_image: ['55', 0] } },
  '57': { class_type: 'KSamplerAdvanced', inputs: { noise_seed: 9, positive: ['6', 0], negative: ['7', 0] } }
};
const w = patch(wan, { prompt: 'old photo of a man smiling, slow push in', frames: 81, aspect: 9 / 16, seed: 7 });
assert.strictEqual(w['6'].inputs.text, 'old photo of a man smiling, slow push in');
assert.strictEqual(w['7'].inputs.text, 'blurry');
assert.strictEqual(w['55'].inputs.length, 81);
assert.deepStrictEqual([w['55'].inputs.width, w['55'].inputs.height], [720, 1280]);
assert.strictEqual(w['3'].inputs.seed, 7); assert.strictEqual(w['57'].inputs.noise_seed, 7);

const ph = { '1': { class_type: 'Whatever', inputs: { text: '{{prompt}}' } } };
assert.strictEqual(patch(ph, { prompt: 'x', seed: 1 })['1'].inputs.text, 'x');
console.log('comfy patch OK');
