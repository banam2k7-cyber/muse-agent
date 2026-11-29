'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { request } = require('./dev-paths.cjs').loadExtension('client');

(async () => {
  const token = (await fs.readFile(path.join(process.env.LOCALAPPDATA, 'MuseAgent/auth-token'), 'utf8')).trim();
  const config = {
    url: 'https://muse.ai/thread/new',
    input_selector: 'textarea[aria-label="Message"]', send_selector: 'button[aria-label="Send"]',
    response_selector: '[data-message-role="assistant"] [data-hatch-assistant-message-body]',
    stop_selector: 'button[aria-label="Stop"]',
    timeout_seconds: 180, stable_seconds: 4,
  };
  const base = (process.env.MUSE_AGENT_BACKEND_URL || 'http://127.0.0.1:8766').replace(/\/+$/, '');
  await request(base, token, '/api/browser/config', 'PUT', config);
  console.log('Saved Muse selectors and new-side-chat URL.');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
