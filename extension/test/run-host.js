'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { runTests } = require('@vscode/test-electron');

(async () => {
  const workspace = path.resolve(__dirname, '../../artifacts/test-workspace/vscode-' + Date.now());
  await fs.mkdir(workspace, { recursive: true });
  await runTests({
    vscodeExecutablePath: path.join(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/Code.exe'),
    extensionDevelopmentPath: process.argv.includes('--packaged') ? path.resolve(__dirname, '../../artifacts/packaged-extension-' + require('../package.json').version + '/extension') : path.resolve(__dirname, '..'),
    extensionTestsPath: path.resolve(__dirname, 'host.test.js'),
    extensionTestsEnv: { MUSE_TEST_BROWSER: process.argv.includes('--browser') ? '1' : '0' },
    launchArgs: [workspace, '--disable-workspace-trust', '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--user-data-dir=' + path.join(workspace, '.profile'), '--extensions-dir=' + path.join(workspace, '.extensions')],
  });
})().catch(error => { console.error(error); process.exitCode = 1; });
