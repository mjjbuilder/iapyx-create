// Finds NVIDIA GPUs (nvidia-smi ships with the driver) and system memory.
const os = require('os');
const { execFile } = require('child_process');

function nvidia() {
  return new Promise(resolve => {
    execFile('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 8000 }, (err, out) => {
      if (err) return resolve([]);
      resolve(out.trim().split(/\r?\n/).filter(Boolean).map(l => {
        const [name, mem, driver] = l.split(',').map(s => s.trim());
        return { name, vramGb: Math.round(+mem / 1024), driver };
      }));
    });
  });
}

async function detect() {
  const gpus = await nvidia();
  return {
    gpus,
    bestVramGb: gpus.reduce((a, g) => Math.max(a, g.vramGb), 0),
    ramGb: Math.round(os.totalmem() / 1024 ** 3),
    cpus: os.cpus().length,
    platform: process.platform
  };
}

module.exports = { detect };
