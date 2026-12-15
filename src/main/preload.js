const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, ...a) => ipcRenderer.invoke(ch, ...a);

function fileUrl(p) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  return 'file://' + s.split('/').map(encodeURIComponent).join('/').replace(/^\/([A-Za-z])%3A/, '/$1:');
}

contextBridge.exposeInMainWorld('api', {
  invoke,
  fileUrl,
  onJob: fn => ipcRenderer.on('job', (_e, d) => fn(d)),
  platform: process.platform
});
