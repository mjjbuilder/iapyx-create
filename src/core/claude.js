// Bridge to the Claude Code CLI ("claude"), so the assistant uses your Claude
// subscription login instead of an API key. Each message runs `claude -p` inside the
// project folder; --continue keeps one conversation per project. The prompt goes in
// on stdin so nothing has to be quoted for the shell.
const { spawn } = require('child_process');
const settings = require('./settings');

function ask(dir, prompt, { onEvent, fresh } = {}) {
  const bin = settings.get().claudePath || 'claude';
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
    '--allowedTools', 'Read,Edit,Write,Glob,Grep'];
  if (!fresh) args.push('--continue');
  const proc = spawn(bin, args, { cwd: dir, shell: process.platform === 'win32', windowsHide: true });
  const done = new Promise((resolve, reject) => {
    let buf = '', final = '', err = '';
    proc.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.type === 'assistant' && j.message) {
          for (const c of j.message.content || []) {
            if (c.type === 'text' && onEvent) onEvent({ type: 'text', text: c.text });
            if (c.type === 'tool_use' && onEvent) onEvent({ type: 'tool', name: c.name, input: c.input });
          }
        }
        if (j.type === 'result') final = j.result || '';
      }
    });
    proc.stderr.on('data', d => { err += d; });
    proc.on('error', e => reject(new Error(`Could not start Claude Code (${bin}). Install it from https://claude.com/claude-code and run "claude" once to log in. ${e.message}`)));
    proc.on('close', code => {
      if (code !== 0 && !final) {
        // --continue fails when there is no earlier conversation in this folder: retry fresh
        if (!fresh && /no conversation|not found to continue/i.test(err)) return resolve(ask(dir, prompt, { onEvent, fresh: true }).promise);
        return reject(new Error(err.trim() || `claude exited ${code}`));
      }
      resolve(final);
    });
  });
  proc.stdin.write(prompt);
  proc.stdin.end();
  return { proc, promise: done };
}

module.exports = { ask };
