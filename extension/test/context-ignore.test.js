'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { WorkspaceTools } = require('../dist/tools');

test('list/search/read exclude generated directories and root gitignore/museignore patterns', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-context-'));
  for (const dir of ['src', 'artifacts', 'dist', 'build', 'coverage', '.cache', 'generated-data']) {
    await fs.mkdir(path.join(root, dir));
    await fs.writeFile(path.join(root, dir, 'sample.txt'), 'HEAVY_CONTEXT_MARKER');
  }
  await fs.writeFile(path.join(root, '.gitignore'), 'generated-data/\n*.dump\n');
  await fs.writeFile(path.join(root, '.museignore'), 'src/private.txt\n!keep.dump\n');
  await fs.writeFile(path.join(root, 'src/private.txt'), 'HEAVY_CONTEXT_MARKER');
  await fs.writeFile(path.join(root, 'drop.dump'), 'HEAVY_CONTEXT_MARKER');
  await fs.writeFile(path.join(root, 'keep.dump'), 'small allowed fixture');
  const tools = new WorkspaceTools(root);
  await assert.rejects(tools.resolve('generated-data', { directory: true }), /gitignore\/\.museignore/);
  const listing = await tools.execute('list_files', { path: '.' });
  assert.ok(listing.files.includes('src/sample.txt')); assert.ok(listing.files.includes('keep.dump'));
  for (const name of ['artifacts/sample.txt', 'dist/sample.txt', 'build/sample.txt', 'coverage/sample.txt', '.cache/sample.txt', 'generated-data/sample.txt', 'src/private.txt', 'drop.dump']) {
    assert.ok(!listing.files.includes(name), name);
    assert.equal((await tools.execute('read_file', { path: name })).ok, false, name);
  }
  const matches = await tools.execute('search', { path: '.', query: 'HEAVY_CONTEXT_MARKER' });
  assert.deepEqual(matches.matches.map(item => item.path), ['src/sample.txt']);
  await fs.writeFile(path.join(root, '.museignore'), '!keep.dump\n');
  assert.equal((await tools.execute('read_file', { path: 'src/private.txt' })).ok, true, 'Refresh ignore rules between tool calls');
});
