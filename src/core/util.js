const fs = require('fs');
const path = require('path');

// path that doesn't exist yet: x.mp3, x_2.mp3, ...
function uniq(p) {
  if (!fs.existsSync(p)) return p;
  const { dir, name, ext } = path.parse(p);
  for (let i = 2; ; i++) { const c = path.join(dir, `${name}_${i}${ext}`); if (!fs.existsSync(c)) return c; }
}
module.exports = { uniq };
