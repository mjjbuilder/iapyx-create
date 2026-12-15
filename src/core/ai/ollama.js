// Local text models through Ollama (http://127.0.0.1:11434).
class Ollama {
  constructor(url) { this.url = (url || 'http://127.0.0.1:11434').replace(/\/$/, ''); }

  async models() {
    try {
      const r = await fetch(this.url + '/api/tags', { signal: AbortSignal.timeout(3000) });
      return r.ok ? (await r.json()).models.map(m => m.name) : null;
    } catch { return null; }
  }

  // Download a model, reporting progress 0..1.
  async pull(model, onProgress) {
    const r = await fetch(this.url + '/api/pull', { method: 'POST', body: JSON.stringify({ model, stream: true }) });
    if (!r.ok) throw new Error('Ollama pull failed: ' + r.status);
    await readLines(r, j => {
      if (j.error) throw new Error(j.error);
      if (onProgress) onProgress({ stage: j.status, pct: j.total ? j.completed / j.total : null });
    });
  }

  // Streaming chat. onToken gets each piece of text.
  async chat(model, messages, onToken, signal) {
    const r = await fetch(this.url + '/api/chat', { method: 'POST', signal, body: JSON.stringify({ model, messages, stream: true, options: { num_ctx: 16384 } }) });
    if (!r.ok) throw new Error(`Ollama: ${r.status} ${await r.text()}`);
    let text = '';
    await readLines(r, j => {
      if (j.error) throw new Error(j.error);
      const t = (j.message && j.message.content) || '';
      text += t; if (onToken && t) onToken(t);
    });
    return text.replace(/<think>[\s\S]*?<\/think>\s*/g, '');
  }
}

async function readLines(res, fn) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (line) fn(JSON.parse(line));
    }
  }
  if (buf.trim()) fn(JSON.parse(buf));
}

module.exports = { Ollama };
