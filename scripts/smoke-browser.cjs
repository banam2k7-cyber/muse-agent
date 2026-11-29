'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { connectAgent } = require('./dev-paths.cjs').loadExtension('client');

(async () => {
  const token = (await fs.readFile(path.join(process.env.LOCALAPPDATA, 'MuseAgent/auth-token'), 'utf8')).trim();
  let final, failure;
  const connection = connectAgent('http://127.0.0.1:8766', token, {
    provider: 'browser', workspace: require('./dev-paths.cjs').demo,
    prompt: 'Connectivity test only. Do not use tools or your own cloud computer. Return a protocol version 2 final action, echo the current request_id, message exactly MUSE_BROWSER_OK.',
    max_steps: 2,
  }, {
    execute: async () => ({ ok: false, denied: true, error: 'Connectivity test allows no tools' }),
    onEvent: event => {
      if (event.type === 'status') console.log(event.message);
      if (event.type === 'final') final = event.message;
      if (event.type === 'error') failure = event.message;
    },
    onError: error => { failure = error.message; },
  });
  const watchdog = setTimeout(() => connection.stop(), 220000);
  await connection.done;
  clearTimeout(watchdog);
  if (failure || final !== 'MUSE_BROWSER_OK') throw new Error(failure || 'Unexpected Muse response: ' + final);
  console.log('MUSE_BROWSER_PASS: real Playwright -> Muse -> valid agent JSON -> FastAPI WebSocket');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
