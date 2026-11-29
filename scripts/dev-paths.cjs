'use strict';
const path = require('node:path');
const fs = require('node:fs');
const repo = path.resolve(__dirname, '..');
const home = path.resolve(process.env.MUSE_AGENT_DEV_HOME || path.join(path.dirname(repo), path.basename(repo) + '-runtime'));
// Never stage dependencies inside the source workspace, even with an override.
const relative = path.relative(repo, home);
if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('MUSE_AGENT_DEV_HOME must be outside the source workspace');
const extension = path.join(home, 'extension');
module.exports = {
  repo, home, extension, artifacts: path.join(home, 'artifacts'),
  python: path.join(home, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  demo: path.join(home, 'demo-workspace'), cache: path.join(home, 'cache'),
  loadExtension(module) {
    const target = path.join(extension, 'dist', module);
    if (!fs.existsSync(target + '.js')) throw new Error('Build first: node scripts/dev.cjs build');
    return require(target);
  },
};
