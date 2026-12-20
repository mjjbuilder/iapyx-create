// Describe the whole footage library without the app open (e.g. overnight).
//   node scripts/describe-all.js --data "C:\Users\<you>\AppData\Roaming\Iapyx Create" [--limit 500] [--parallel 2] [--no-wait] [--no-scan]
// Uses the app's settings (footage folders, library model) and the same index, so the
// app's Footage library page shows the results (and can search them) as they come in.
// Runs through Claude Code on your subscription. At a usage limit it waits and carries
// on (unless --no-wait). Progress goes to the console and to describe-log.txt in the data folder.
const fs = require('fs');
const path = require('path');
const settings = require('../src/core/settings');
const { Library } = require('../src/core/library');

const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i < 0 ? def : process.argv[i + 1]; };
const flag = name => process.argv.includes('--' + name);
const data = arg('data', process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'Iapyx Create') : '');
if (!data || !fs.existsSync(path.join(data, 'settings.json'))) { console.error(`No Iapyx Create settings in "${data}". Pass --data <the app's data folder>.`); process.exit(1); }
settings.init(data);
const s = settings.get();
const logFile = path.join(data, 'describe-log.txt');
const log = m => { const line = `${new Date().toLocaleString()}  ${m}`; console.log(line); fs.appendFileSync(logFile, line + '\n'); };

let stop = false;
process.on('SIGINT', () => { stop = true; log('Stopping after the current request…'); });

(async () => {
  const lib = new Library(data);
  if (!flag('no-scan')) { log(`Looking for new videos and photos in: ${s.footageRoots.join(', ')}`); const st = lib.scan(s.footageRoots); log(`${st.total} found, ${st.described} described, ${st.todo} to go.`); }
  const st = lib.status();
  const limit = +arg('limit', st.todo) || st.todo, parallel = +arg('parallel', 2) || 2;
  log(`Describing ${Math.min(limit, st.todo)} with ${s.claude.indexModel}, ${parallel} at a time.`);
  const r = await lib.describe(s.claude, { model: s.claude.indexModel, limit, parallel, waitOnLimit: !flag('no-wait'), isCancelled: () => stop, log });
  log(`Done: ${r.described} described, ${r.left} left.`);
})().catch(e => { log('Stopped: ' + e.message); process.exit(1); });
