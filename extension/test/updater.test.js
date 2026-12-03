'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  RELEASES_URL,
  UpdateManager,
  compareVersions,
  downloadAndVerifyVsix,
  fetchLatestRelease,
  isNewerVersion,
  isTrustedReleaseUrl,
  parseSha256Sums,
  parseVersion,
  verifyFileSha256,
} = require('../dist/updater');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function withHttpServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('version parsing and comparison', () => {
  assert.deepEqual(parseVersion('0.4.1'), [0, 4, 1]);
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseVersion(' V2.0.10 '), [2, 0, 10]);
  assert.equal(parseVersion('0.4.1-beta.1'), null);
  assert.equal(parseVersion('invalid'), null);
  assert.equal(compareVersions('0.4.2', '0.4.1'), 1);
  assert.equal(compareVersions('v0.4.1', '0.4.1'), 0);
  assert.equal(compareVersions('0.3.9', '0.4.0'), -1);
  assert.equal(isNewerVersion('v0.5.0', '0.4.1'), true);
  assert.equal(isNewerVersion('v0.4.1', '0.4.1'), false);
  assert.equal(isNewerVersion('v0.4.2-rc1', '0.4.1'), false);
});

test('SHA256SUMS parsing, file verification, and trusted URL validation', async () => {
  const sample = Buffer.from('vsix-binary-content');
  const hex = sha256Hex(sample);
  const parsed = parseSha256Sums(
    `${hex}  ./muse-agent-trial-0.4.2.vsix\n${'a'.repeat(64)} *other.vsix\nbad-line\n`,
  );
  assert.equal(parsed.get('muse-agent-trial-0.4.2.vsix'), hex);
  assert.equal(parsed.get('other.vsix'), 'a'.repeat(64));
  assert.equal(parsed.size, 2);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-updater-sha-'));
  try {
    const filePath = path.join(tmpDir, 'test.vsix');
    await fs.writeFile(filePath, sample);
    assert.equal(await verifyFileSha256(filePath, hex), true);
    assert.equal(await verifyFileSha256(filePath, '0'.repeat(64)), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  assert.equal(isTrustedReleaseUrl('https://github.com/banam2k7-cyber/muse-agent/releases'), true);
  assert.equal(isTrustedReleaseUrl('https://objects.githubusercontent.com/abc/file.vsix'), true);
  assert.equal(isTrustedReleaseUrl('https://evil.example.com/file.vsix'), false);
  assert.equal(isTrustedReleaseUrl('http://github.com/file.vsix'), false);
  assert.equal(isTrustedReleaseUrl('http://127.0.0.1:8080/file.vsix', false), false);
  assert.equal(isTrustedReleaseUrl('http://127.0.0.1:8080/file.vsix', true), true);
});

test('fetchLatestRelease handles 200 + ETag, 304, draft/prerelease skip, and rate-limit redirect fallback', async () => {
  let reqCount = 0;
  await withHttpServer((req, res) => {
    reqCount += 1;
    if (req.url === '/api/latest') {
      if (req.headers['if-none-match'] === '"v0.4.2"') {
        res.writeHead(304, { ETag: '"v0.4.2"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"v0.4.2"' });
      res.end(
        JSON.stringify({
          tag_name: 'v0.4.2',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/banam2k7-cyber/muse-agent/releases/tag/v0.4.2',
          assets: [
            { name: 'muse-agent-trial-0.4.2.vsix', browser_download_url: 'https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.2/muse-agent-trial-0.4.2.vsix' },
            { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/banam2k7-cyber/muse-agent/releases/download/v0.4.2/SHA256SUMS.txt' },
          ],
        }),
      );
      return;
    }
    if (req.url === '/api/prerelease') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tag_name: 'v0.5.0', prerelease: true, assets: [] }));
      return;
    }
    if (req.url === '/api/ratelimit') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'rate limit exceeded' }));
      return;
    }
    if (req.url === '/releases/latest') {
      res.writeHead(302, { Location: 'https://github.com/banam2k7-cyber/muse-agent/releases/tag/v0.4.5' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  }, async baseUrl => {
    const first = await fetchLatestRelease({ apiUrl: `${baseUrl}/api/latest`, allowUnsafeHosts: true });
    assert.equal(first.notModified, false);
    assert.equal(first.etag, '"v0.4.2"');
    assert.equal(first.release?.version, '0.4.2');
    assert.equal(first.release?.vsixName, 'muse-agent-trial-0.4.2.vsix');

    const second = await fetchLatestRelease({ apiUrl: `${baseUrl}/api/latest`, etag: '"v0.4.2"', allowUnsafeHosts: true });
    assert.equal(second.notModified, true);
    assert.equal(second.etag, '"v0.4.2"');

    const pre = await fetchLatestRelease({ apiUrl: `${baseUrl}/api/prerelease`, allowUnsafeHosts: true });
    assert.equal(pre.notModified, false);
    assert.equal(pre.release, null);

    const fallback = await fetchLatestRelease({
      apiUrl: `${baseUrl}/api/ratelimit`,
      latestPageUrl: `${baseUrl}/releases/latest`,
      allowUnsafeHosts: true,
    });
    assert.equal(fallback.notModified, false);
    assert.equal(fallback.release?.version, '0.4.5');
    assert.equal(fallback.release?.vsixName, 'muse-agent-trial-0.4.5.vsix');
    assert.ok(reqCount >= 4);
  });
});

test('downloadAndVerifyVsix downloads, verifies SHA-256, rejects mismatches, and rejects untrusted redirects', async () => {
  const vsixBytes = Buffer.from('PK\x03\x04dummy-vsix-payload');
  const validHex = sha256Hex(vsixBytes);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-updater-dl-'));

  try {
    await withHttpServer((req, res) => {
      if (req.url === '/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${validHex}  muse-agent-trial-0.4.2.vsix\n`);
        return;
      }
      if (req.url === '/SHA256SUMS-bad.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${'f'.repeat(64)}  muse-agent-trial-0.4.2.vsix\n`);
        return;
      }
      if (req.url === '/SHA256SUMS-missing.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${validHex}  other-file.vsix\n`);
        return;
      }
      if (req.url === '/muse-agent-trial-0.4.2.vsix') {
        res.writeHead(200, { 'Content-Length': String(vsixBytes.length) });
        res.end(vsixBytes);
        return;
      }
      if (req.url === '/redirect-evil') {
        res.writeHead(302, { Location: 'https://evil.example.com/muse-agent-trial-0.4.2.vsix' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    }, async baseUrl => {
      const stages = [];
      const res = await downloadAndVerifyVsix({
        release: {
          version: '0.4.2',
          tag: 'v0.4.2',
          releaseUrl: `${baseUrl}/releases/tag/v0.4.2`,
          vsixUrl: `${baseUrl}/muse-agent-trial-0.4.2.vsix`,
          vsixName: 'muse-agent-trial-0.4.2.vsix',
          sha256Url: `${baseUrl}/SHA256SUMS.txt`,
        },
        storageDir: tmpDir,
        allowUnsafeHosts: true,
        onProgress: stage => stages.push(stage),
      });
      assert.ok(stages.includes('downloading'));
      assert.ok(stages.includes('verifying'));
      assert.equal(path.basename(res.vsixPath), 'muse-agent-trial-0.4.2.vsix');
      assert.deepEqual(await fs.readFile(res.vsixPath), vsixBytes);
      await res.cleanup();

      await assert.rejects(
        () => downloadAndVerifyVsix({
          release: {
            version: '0.4.2',
            tag: 'v0.4.2',
            releaseUrl: `${baseUrl}/releases/tag/v0.4.2`,
            vsixUrl: `${baseUrl}/muse-agent-trial-0.4.2.vsix`,
            vsixName: 'muse-agent-trial-0.4.2.vsix',
            sha256Url: `${baseUrl}/SHA256SUMS-bad.txt`,
          },
          storageDir: tmpDir,
          allowUnsafeHosts: true,
        }),
        /SHA-256/,
      );

      await assert.rejects(
        () => downloadAndVerifyVsix({
          release: {
            version: '0.4.2',
            tag: 'v0.4.2',
            releaseUrl: `${baseUrl}/releases/tag/v0.4.2`,
            vsixUrl: `${baseUrl}/muse-agent-trial-0.4.2.vsix`,
            vsixName: 'muse-agent-trial-0.4.2.vsix',
            sha256Url: `${baseUrl}/SHA256SUMS-missing.txt`,
          },
          storageDir: tmpDir,
          allowUnsafeHosts: true,
        }),
        /Không tìm thấy mã SHA-256/,
      );

      await assert.rejects(
        () => downloadAndVerifyVsix({
          release: {
            version: '0.4.2',
            tag: 'v0.4.2',
            releaseUrl: `${baseUrl}/releases/tag/v0.4.2`,
            vsixUrl: `${baseUrl}/redirect-evil`,
            vsixName: 'muse-agent-trial-0.4.2.vsix',
            sha256Url: `${baseUrl}/SHA256SUMS.txt`,
          },
          storageDir: tmpDir,
          allowUnsafeHosts: true,
        }),
        /không tin cậy/,
      );

      const remaining = await fs.readdir(path.join(tmpDir, 'updates'));
      assert.deepEqual(remaining, []);
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UpdateManager handles cache TTL, dismiss, busy guard, install -> reload/later, and error fallback', async () => {
  const vsixBytes = Buffer.from('PK\x03\x04valid-vsix');
  const validHex = sha256Hex(vsixBytes);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-updater-mgr-'));

  try {
    await withHttpServer((req, res) => {
      if (req.url === '/api/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"e1"' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.5.0',
            html_url: `${req.headers.host ? `http://${req.headers.host}` : ''}/releases/tag/v0.5.0`,
            assets: [
              { name: 'muse-agent-trial-0.5.0.vsix', browser_download_url: `http://${req.headers.host}/muse-agent-trial-0.5.0.vsix` },
              { name: 'SHA256SUMS.txt', browser_download_url: `http://${req.headers.host}/SHA256SUMS.txt` },
            ],
          }),
        );
        return;
      }
      if (req.url === '/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${validHex}  muse-agent-trial-0.5.0.vsix\n`);
        return;
      }
      if (req.url === '/muse-agent-trial-0.5.0.vsix') {
        res.writeHead(200, { 'Content-Length': String(vsixBytes.length) });
        res.end(vsixBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    }, async baseUrl => {
      let cache;
      let busy = false;
      let shouldFailInstall = false;
      let currentTime = 1_000_000;
      const states = [];
      const blocked = [];
      const installedPaths = [];
      const openedUrls = [];
      let reloaded = 0;

      const mgr = new UpdateManager({
        currentVersion: '0.4.1',
        storageDir: tmpDir,
        autoCheckEnabled: () => true,
        isBusy: () => busy,
        getCache: () => cache,
        setCache: async next => { cache = next; },
        installVsix: async p => {
          if (shouldFailInstall) throw new Error('VS Code install failed');
          installedPaths.push(p);
        },
        reloadWindow: async () => { reloaded += 1; },
        openExternalUrl: async url => { openedUrls.push(url); },
        onStateChange: s => states.push(s),
        onBusyBlocked: m => blocked.push(m),
        now: () => currentTime,
        apiUrl: `${baseUrl}/api/latest`,
        allowUnsafeHosts: true,
      });

      // 1. Background check finds 0.5.0
      const s1 = await mgr.checkForUpdates({ force: false });
      assert.equal(s1.status, 'available');
      assert.equal(s1.release.version, '0.5.0');

      // 2. Dismiss hides it on subsequent non-forced checks within/after TTL
      await mgr.dismiss();
      assert.equal(mgr.getState().status, 'idle');
      const s2 = await mgr.checkForUpdates({ force: false });
      assert.equal(s2.status, 'idle');

      // 3. Forced check surfaces dismissed version
      const s3 = await mgr.checkForUpdates({ force: true });
      assert.equal(s3.status, 'available');

      // 4. Busy guard blocks installUpdate cleanly
      busy = true;
      await mgr.installUpdate();
      assert.equal(blocked.length, 1);
      assert.equal(mgr.getState().status, 'available');
      busy = false;

      // 5. Install failure transitions to error state & opens GitHub Releases fallback
      shouldFailInstall = true;
      await mgr.installUpdate();
      assert.equal(mgr.getState().status, 'error');
      await mgr.openReleases();
      assert.equal(openedUrls.length, 1);
      assert.match(openedUrls[0], /\/releases\/tag\/v0\.5\.0$/);

      // 6. Retry install succeeds -> installed -> reloadWindow & dismiss ("Để sau")
      shouldFailInstall = false;
      await mgr.installUpdate();
      assert.equal(mgr.getState().status, 'installed');
      assert.equal(installedPaths.length, 1);
      assert.ok(states.some(s => s.status === 'downloading' && s.stage === 'installing'));

      await mgr.reloadWindow();
      assert.equal(reloaded, 1);

      await mgr.dismiss();
      assert.equal(mgr.getState().status, 'idle');

      // 7. openReleases when idle opens RELEASES_URL
      await mgr.openReleases();
      assert.equal(openedUrls[1], RELEASES_URL);
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UpdateManager guards forced check during background check and ignores dismiss while downloading', async () => {
  const vsixBytes = Buffer.from('PK\x03\x04slow-vsix');
  const validHex = sha256Hex(vsixBytes);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-updater-race-'));

  try {
    let releaseSlowApi;
    let apiHits = 0;
    await withHttpServer((req, res) => {
      if (req.url === '/api/latest') {
        apiHits += 1;
        const sendPayload = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              tag_name: 'v0.6.0',
              html_url: `http://${req.headers.host}/releases/tag/v0.6.0`,
              assets: [
                { name: 'muse-agent-trial-0.6.0.vsix', browser_download_url: `http://${req.headers.host}/muse-agent-trial-0.6.0.vsix` },
                { name: 'SHA256SUMS.txt', browser_download_url: `http://${req.headers.host}/SHA256SUMS.txt` },
              ],
            }),
          );
        };
        if (apiHits === 1) {
          releaseSlowApi = sendPayload;
          return;
        }
        sendPayload();
        return;
      }
      if (req.url === '/SHA256SUMS.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${validHex}  muse-agent-trial-0.6.0.vsix\n`);
        return;
      }
      if (req.url === '/muse-agent-trial-0.6.0.vsix') {
        res.writeHead(200, { 'Content-Length': String(vsixBytes.length) });
        res.end(vsixBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    }, async baseUrl => {
      let cache = { checkedAt: 0, dismissedVersion: '0.6.0' };
      let resumeInstall;
      const mgr = new UpdateManager({
        currentVersion: '0.4.1',
        storageDir: tmpDir,
        autoCheckEnabled: () => true,
        isBusy: () => false,
        getCache: () => cache,
        setCache: async next => { cache = next; },
        installVsix: async () => new Promise(resolve => { resumeInstall = resolve; }),
        reloadWindow: async () => {},
        openExternalUrl: async () => {},
        onStateChange: () => {},
        now: () => 10_000_000,
        checkIntervalMs: 1000,
        apiUrl: `${baseUrl}/api/latest`,
        allowUnsafeHosts: true,
      });

      const waitUntil = async (pred, label) => {
        const deadline = Date.now() + 5000;
        while (!pred()) {
          if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
          await new Promise(r => setTimeout(r, 10));
        }
      };

      const bgPromise = mgr.checkForUpdates({ force: false });
      await waitUntil(() => Boolean(releaseSlowApi), 'slow API request');
      const forcedPromise = mgr.checkForUpdates({ force: true });
      releaseSlowApi();

      const [bgState, forcedState] = await Promise.all([bgPromise, forcedPromise]);
      assert.equal(bgState.status, 'idle');
      assert.equal(forcedState.status, 'available');

      const installPromise = mgr.installUpdate();
      await waitUntil(() => Boolean(resumeInstall), 'installVsix call');
      await mgr.dismiss();
      assert.equal(mgr.getState().status, 'downloading');
      resumeInstall();
      await installPromise;
      assert.equal(mgr.getState().status, 'installed');
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UpdateManager bypassCache checks GitHub immediately with ETag and surfaces new release', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-updater-bypass-'));
  try {
    let seenEtag;
    let phase = '304';
    await withHttpServer((req, res) => {
      if (req.url === '/api/latest') {
        seenEtag = req.headers['if-none-match'];
        if (phase === '304' && seenEtag === '"old-tag"') {
          res.writeHead(304, { ETag: '"old-tag"' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"new-tag"' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.7.0',
            html_url: `http://${req.headers.host}/releases/tag/v0.7.0`,
            assets: [
              { name: 'muse-agent-trial-0.7.0.vsix', browser_download_url: `http://${req.headers.host}/muse-agent-trial-0.7.0.vsix` },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    }, async baseUrl => {
      let cache = {
        checkedAt: 9_999_900,
        etag: '"old-tag"',
        latest: null,
        dismissedVersion: '0.6.5',
      };
      const mgr = new UpdateManager({
        currentVersion: '0.4.1',
        storageDir: tmpDir,
        autoCheckEnabled: () => true,
        isBusy: () => false,
        getCache: () => cache,
        setCache: async next => { cache = next; },
        installVsix: async () => {},
        reloadWindow: async () => {},
        openExternalUrl: async () => {},
        onStateChange: () => {},
        now: () => 10_000_000,
        checkIntervalMs: 300_000,
        apiUrl: `${baseUrl}/api/latest`,
        allowUnsafeHosts: true,
      });

      const s1 = await mgr.checkForUpdates({ force: false, bypassCache: true });
      assert.equal(seenEtag, '"old-tag"');
      assert.equal(s1.status, 'idle');

      phase = 'new';
      const s2 = await mgr.checkForUpdates({ force: false, bypassCache: true });
      assert.equal(s2.status, 'available');
      assert.equal(s2.release.version, '0.7.0');

      await mgr.dismiss();
      assert.equal(mgr.getState().status, 'idle');
      const s3 = await mgr.checkForUpdates({ force: false, bypassCache: true });
      assert.equal(s3.status, 'idle');
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UpdateManager preserves error on background check, respects oncePerSession, and deduplicates state emissions', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-updater-refine-'));
  try {
    let apiHits = 0;
    await withHttpServer((req, res) => {
      if (req.url === '/api/latest') {
        apiHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"t8"' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.8.0',
            html_url: `http://${req.headers.host}/releases/tag/v0.8.0`,
            assets: [
              { name: 'muse-agent-trial-0.8.0.vsix', browser_download_url: `http://${req.headers.host}/muse-agent-trial-0.8.0.vsix` },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    }, async baseUrl => {
      let cache;
      const emitted = [];
      const mgr = new UpdateManager({
        currentVersion: '0.4.1',
        storageDir: tmpDir,
        autoCheckEnabled: () => true,
        isBusy: () => false,
        getCache: () => cache,
        setCache: async next => { cache = next; },
        installVsix: async () => { throw new Error('boom'); },
        reloadWindow: async () => {},
        openExternalUrl: async () => {},
        onStateChange: s => emitted.push(s.status),
        now: () => 20_000_000,
        checkIntervalMs: 300_000,
        apiUrl: `${baseUrl}/api/latest`,
        allowUnsafeHosts: true,
      });

      await mgr.checkForUpdates({ force: false, bypassCache: true, oncePerSession: true });
      assert.equal(apiHits, 1);

      // Second startup check with oncePerSession uses cache and does not re-hit network or re-emit 'available'
      const emittedCountBefore = emitted.length;
      await mgr.checkForUpdates({ force: false, bypassCache: true, oncePerSession: true });
      assert.equal(apiHits, 1);
      assert.equal(emitted.length, emittedCountBefore);

      // Trigger error state (missing SHA256SUMS.txt in this mock release)
      await mgr.installUpdate();
      assert.equal(mgr.getState().status, 'error');

      // Background check must preserve error state
      const afterBg = await mgr.checkForUpdates({ force: false, bypassCache: true });
      assert.equal(afterBg.status, 'error');
      assert.equal(apiHits, 1);

      // Forced check still recovers to available
      const afterForce = await mgr.checkForUpdates({ force: true });
      assert.equal(afterForce.status, 'available');
      assert.equal(apiHits, 2);
    });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
