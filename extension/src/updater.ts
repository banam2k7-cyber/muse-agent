import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';

export const GITHUB_OWNER = 'banam2k7-cyber';
export const GITHUB_REPO = 'muse-agent';
export const RELEASES_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`;
export const LATEST_RELEASE_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
export const LATEST_API_URL = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
export const DEFAULT_CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 10 * 60 * 1000;
export const MAX_VSIX_BYTES = 100 * 1024 * 1024;
export const MAX_SHA_BYTES = 64 * 1024;
export const TRUSTED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const SAFE_VSIX_NAME = /^[A-Za-z0-9._-]+\.vsix$/;
const MAX_REDIRECTS = 5;
const REQUEST_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

export interface ReleaseInfo {
  version: string;
  tag: string;
  releaseUrl: string;
  vsixUrl: string;
  vsixName: string;
  sha256Url?: string;
  notes?: string;
}

export type UpdateBannerState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'available'; currentVersion: string; release: ReleaseInfo }
  | {
      status: 'downloading';
      currentVersion: string;
      release: ReleaseInfo;
      stage: 'downloading' | 'verifying' | 'installing';
      percent?: number;
    }
  | { status: 'installed'; currentVersion: string; release: ReleaseInfo }
  | {
      status: 'error';
      currentVersion: string;
      release?: ReleaseInfo;
      message: string;
      releasesUrl: string;
    };

export interface UpdateCache {
  checkedAt: number;
  etag?: string;
  latest?: ReleaseInfo | null;
  dismissedVersion?: string;
}

export interface UpdateHost {
  currentVersion: string;
  storageDir: string;
  autoCheckEnabled: () => boolean;
  isBusy: () => boolean;
  getCache: () => UpdateCache | undefined;
  setCache: (cache: UpdateCache) => Promise<void>;
  installVsix: (vsixPath: string) => Promise<void>;
  reloadWindow: () => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  onStateChange: (state: UpdateBannerState) => void;
  onBusyBlocked?: (message: string) => void;
  log?: (line: string) => void;
  now?: () => number;
  fetchImpl?: typeof fetch;
  apiUrl?: string;
  latestPageUrl?: string;
  allowUnsafeHosts?: boolean;
  checkIntervalMs?: number;
}

export type FetchLatestResult =
  | { notModified: true; etag?: string }
  | { notModified: false; etag?: string; release: ReleaseInfo | null };

interface FetchOptions {
  fetchImpl?: typeof fetch;
  allowUnsafeHosts?: boolean;
  timeoutMs?: number;
}

/** Parse a strict `MAJOR.MINOR.PATCH` version string (optional leading `v`/`V`). */
export function parseVersion(raw: string): [number, number, number] | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^[vV]/, '');
  if (!/^\d+\.\d+\.\d+$/.test(cleaned)) return null;
  const parts = cleaned.split('.').map(part => Number(part));
  if (parts.some(num => !Number.isSafeInteger(num) || num < 0)) return null;
  return [parts[0], parts[1], parts[2]];
}

/** Compare two semantic versions (`-1`, `0`, `1`). */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) {
    throw new Error(`Phiên bản không hợp lệ: "${a}" vs "${b}"`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

/** Return true if `candidate` is strictly newer than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  const pa = parseVersion(candidate);
  const pb = parseVersion(current);
  if (!pa || !pb) return false;
  return compareVersions(candidate, current) > 0;
}

/** Validate that a URL points to a trusted GitHub release host over HTTPS (or localhost in tests). */
export function isTrustedReleaseUrl(rawUrl: string, allowUnsafeHosts = false): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === 'https:') {
      if (TRUSTED_HOSTS.has(host)) return true;
      return allowUnsafeHosts && (host === '127.0.0.1' || host === 'localhost');
    }
    if (allowUnsafeHosts && parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Parse `SHA256SUMS.txt` content into a map of normalized filename -> lowercase hex digest. */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const rawName = match[2].trim().replace(/^\.\//, '');
    const baseName = path.posix.basename(rawName);
    map.set(rawName, hash);
    if (baseName) map.set(baseName, hash);
  }
  return map;
}

/** Stream a file and compare its SHA-256 hex digest against `expectedHex`. */
export async function verifyFileSha256(filePath: string, expectedHex: string): Promise<boolean> {
  const expected = expectedHex.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fsSync.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex').toLowerCase() === expected;
}

/** Fetch a URL while manually following and validating every redirect hop against trusted hosts. */
export async function fetchTrusted(
  url: string,
  init: RequestInit = {},
  options: FetchOptions = {},
): Promise<Response> {
  const fetchFn = options.fetchImpl || fetch;
  const allowUnsafeHosts = Boolean(options.allowUnsafeHosts);
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let currentUrl = url;
  let currentMethod = (init.method || 'GET').toUpperCase();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isTrustedReleaseUrl(currentUrl, allowUnsafeHosts)) {
      throw new Error(`URL không thuộc nguồn phát hành tin cậy: ${currentUrl}`);
    }
    const response = await fetchFn(currentUrl, {
      ...init,
      method: currentMethod,
      redirect: 'manual',
      signal: init.signal || AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      const location = response.headers.get('location');
      if (!location) return response;
      const nextUrl = new URL(location, currentUrl).toString();
      await response.body?.cancel().catch(() => {});
      if (!isTrustedReleaseUrl(nextUrl, allowUnsafeHosts)) {
        throw new Error(`Chuyển hướng tới host không tin cậy: ${nextUrl}`);
      }
      if (response.status === 301 || response.status === 302 || response.status === 303) {
        if (currentMethod !== 'HEAD') currentMethod = 'GET';
      }
      currentUrl = nextUrl;
      continue;
    }

    return response;
  }

  throw new Error('Quá nhiều chuyển hướng khi tải bản cập nhật.');
}

interface GitHubAsset {
  name?: string;
  browser_download_url?: string;
}

interface GitHubReleasePayload {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  html_url?: string;
  body?: string;
  assets?: GitHubAsset[];
}

function parseReleasePayload(
  payload: GitHubReleasePayload,
  allowUnsafeHosts: boolean,
): ReleaseInfo | null {
  if (!payload || payload.draft || payload.prerelease) return null;
  const tag = String(payload.tag_name || '').trim();
  const parsed = parseVersion(tag);
  if (!parsed) return null;
  const version = parsed.join('.');
  const assets = Array.isArray(payload.assets) ? payload.assets : [];

  const vsixAsset = assets.find(asset => {
    const name = typeof asset?.name === 'string' ? asset.name.trim() : '';
    const url = typeof asset?.browser_download_url === 'string' ? asset.browser_download_url.trim() : '';
    return SAFE_VSIX_NAME.test(name) && isTrustedReleaseUrl(url, allowUnsafeHosts);
  });
  if (!vsixAsset?.name || !vsixAsset?.browser_download_url) return null;

  const shaAsset = assets.find(asset => {
    const name = typeof asset?.name === 'string' ? asset.name.trim() : '';
    const url = typeof asset?.browser_download_url === 'string' ? asset.browser_download_url.trim() : '';
    return name === 'SHA256SUMS.txt' && isTrustedReleaseUrl(url, allowUnsafeHosts);
  });

  const releaseUrl =
    typeof payload.html_url === 'string' && isTrustedReleaseUrl(payload.html_url, allowUnsafeHosts)
      ? payload.html_url
      : `${RELEASES_URL}/tag/${tag}`;

  return {
    version,
    tag,
    releaseUrl,
    vsixUrl: vsixAsset.browser_download_url.trim(),
    vsixName: vsixAsset.name.trim(),
    ...(shaAsset?.browser_download_url ? { sha256Url: shaAsset.browser_download_url.trim() } : {}),
    ...(typeof payload.body === 'string' && payload.body.trim() ? { notes: payload.body.trim() } : {}),
  };
}

async function fetchLatestFromRedirect(options: {
  latestPageUrl: string;
  fetchImpl?: typeof fetch;
  allowUnsafeHosts?: boolean;
}): Promise<ReleaseInfo | null> {
  const fetchFn = options.fetchImpl || fetch;
  const allowUnsafeHosts = Boolean(options.allowUnsafeHosts);
  if (!isTrustedReleaseUrl(options.latestPageUrl, allowUnsafeHosts)) {
    throw new Error(`URL không hợp lệ: ${options.latestPageUrl}`);
  }

  let res = await fetchFn(options.latestPageUrl, {
    method: 'HEAD',
    redirect: 'manual',
    headers: { 'User-Agent': 'muse-agent-vscode' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (res.status === 405) {
    res = await fetchFn(options.latestPageUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': 'muse-agent-vscode' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  const location = res.headers.get('location') || '';
  await res.body?.cancel().catch(() => {});
  let resolvedLocation: URL | null = null;
  if (location) {
    try {
      const candidate = new URL(location, options.latestPageUrl);
      if (!isTrustedReleaseUrl(candidate.toString(), allowUnsafeHosts)) {
        throw new Error(`Chuyển hướng tới host không tin cậy: ${candidate.toString()}`);
      }
      resolvedLocation = candidate;
    } catch (err) {
      if (err instanceof Error && err.message.includes('không tin cậy')) throw err;
    }
  }
  const match = resolvedLocation?.pathname.replace(/\/+$/, '').match(/\/releases\/tag\/(v?\d+\.\d+\.\d+)$/i);
  if (!match) {
    if (!res.ok && (res.status < 300 || res.status >= 400)) {
      throw new Error(`Không thể kiểm tra bản mới từ GitHub (HTTP ${res.status}).`);
    }
    return null;
  }

  const tag = match[1];
  const parsed = parseVersion(tag);
  if (!parsed) return null;
  const version = parsed.join('.');
  const vsixName = `muse-agent-trial-${version}.vsix`;
  const repoPrefix = `/${GITHUB_OWNER}/${GITHUB_REPO}`;
  const tagBase = new URL(`${repoPrefix}/releases/download/${tag}`, options.latestPageUrl).toString();
  const releaseUrl = new URL(`${repoPrefix}/releases/tag/${tag}`, options.latestPageUrl).toString();

  return {
    version,
    tag,
    releaseUrl,
    vsixUrl: `${tagBase}/${vsixName}`,
    vsixName,
    sha256Url: `${tagBase}/SHA256SUMS.txt`,
  };
}

/** Query GitHub Releases for the latest stable Muse Agent release. */
export async function fetchLatestRelease(options: {
  etag?: string;
  fetchImpl?: typeof fetch;
  apiUrl?: string;
  latestPageUrl?: string;
  allowUnsafeHosts?: boolean;
} = {}): Promise<FetchLatestResult> {
  const apiUrl = options.apiUrl || LATEST_API_URL;
  const latestPageUrl = options.latestPageUrl || LATEST_RELEASE_URL;
  const allowUnsafeHosts = Boolean(options.allowUnsafeHosts);
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'muse-agent-vscode',
  };
  if (options.etag) headers['If-None-Match'] = options.etag;

  const response = await fetchTrusted(apiUrl, { method: 'GET', headers }, {
    fetchImpl: options.fetchImpl,
    allowUnsafeHosts,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });

  const nextEtag = response.headers.get('etag') || options.etag;

  if (response.status === 304) {
    return { notModified: true, etag: nextEtag };
  }

  if (response.status === 403 || response.status === 429 || response.status >= 500) {
    const fallback = await fetchLatestFromRedirect({
      latestPageUrl,
      fetchImpl: options.fetchImpl,
      allowUnsafeHosts,
    });
    return { notModified: false, release: fallback };
  }

  if (!response.ok) {
    throw new Error(`Không thể kiểm tra bản mới từ GitHub (HTTP ${response.status}).`);
  }

  const payload = (await response.json()) as GitHubReleasePayload;
  return {
    notModified: false,
    etag: nextEtag,
    release: parseReleasePayload(payload, allowUnsafeHosts),
  };
}

async function readTextBounded(response: Response, maxBytes: number): Promise<string> {
  const lenHeader = Number(response.headers.get('content-length') || '0');
  if (lenHeader > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('File SHA256SUMS.txt vượt quá kích thước cho phép.');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('File SHA256SUMS.txt vượt quá kích thước cho phép.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/** Download a release VSIX and verify its SHA-256 against `SHA256SUMS.txt`. */
export async function downloadAndVerifyVsix(options: {
  release: ReleaseInfo;
  storageDir: string;
  onProgress?: (stage: 'downloading' | 'verifying', percent?: number) => void;
  fetchImpl?: typeof fetch;
  allowUnsafeHosts?: boolean;
}): Promise<{ vsixPath: string; cleanup: () => Promise<void> }> {
  const { release, storageDir, onProgress, fetchImpl, allowUnsafeHosts = false } = options;
  if (!SAFE_VSIX_NAME.test(release.vsixName)) {
    throw new Error('Tên file VSIX không hợp lệ.');
  }
  if (!isTrustedReleaseUrl(release.vsixUrl, allowUnsafeHosts)) {
    throw new Error('URL tải VSIX không thuộc nguồn GitHub tin cậy.');
  }
  if (!release.sha256Url || !isTrustedReleaseUrl(release.sha256Url, allowUnsafeHosts)) {
    throw new Error('Bản phát hành thiếu SHA256SUMS.txt để kiểm tra toàn vẹn.');
  }

  onProgress?.('downloading', 0);

  const shaRes = await fetchTrusted(
    release.sha256Url,
    { method: 'GET', headers: { 'User-Agent': 'muse-agent-vscode' } },
    { fetchImpl, allowUnsafeHosts, timeoutMs: REQUEST_TIMEOUT_MS },
  );
  if (!shaRes.ok) {
    throw new Error(`Không tải được SHA256SUMS.txt (HTTP ${shaRes.status}).`);
  }
  const sumsText = await readTextBounded(shaRes, MAX_SHA_BYTES);
  const sums = parseSha256Sums(sumsText);
  const expectedHash = sums.get(release.vsixName);
  if (!expectedHash) {
    throw new Error(`Không tìm thấy mã SHA-256 cho ${release.vsixName} trong SHA256SUMS.txt.`);
  }

  const updatesDir = path.join(storageDir, 'updates');
  await fs.mkdir(updatesDir, { recursive: true });
  const partPath = path.join(updatesDir, `${release.vsixName}.${crypto.randomUUID()}.part`);
  const finalPath = path.join(updatesDir, release.vsixName);

  const cleanup = async () => {
    await fs.rm(partPath, { force: true }).catch(() => {});
    await fs.rm(finalPath, { force: true }).catch(() => {});
  };

  try {
    const vsixRes = await fetchTrusted(
      release.vsixUrl,
      { method: 'GET', headers: { 'User-Agent': 'muse-agent-vscode' } },
      { fetchImpl, allowUnsafeHosts, timeoutMs: DOWNLOAD_TIMEOUT_MS },
    );
    if (!vsixRes.ok || !vsixRes.body) {
      throw new Error(`Không tải được file VSIX (HTTP ${vsixRes.status}).`);
    }

    const totalBytes = Number(vsixRes.headers.get('content-length') || '0');
    if (totalBytes > MAX_VSIX_BYTES) {
      throw new Error('File VSIX vượt quá giới hạn dung lượng 100MB.');
    }

    let received = 0;
    let lastEmit = 0;
    const nodeStream = Readable.fromWeb(vsixRes.body as unknown as import('node:stream/web').ReadableStream);
    const outStream = fsSync.createWriteStream(partPath);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        nodeStream.destroy();
        if (outStream.closed || outStream.destroyed) {
          reject(err);
        } else {
          outStream.once('close', () => reject(err));
          outStream.destroy();
        }
      };

      nodeStream.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_VSIX_BYTES) {
          fail(new Error('File VSIX vượt quá giới hạn dung lượng 100MB.'));
          return;
        }
        const now = Date.now();
        if (totalBytes > 0 && now - lastEmit >= 120) {
          lastEmit = now;
          const pct = Math.min(99, Math.floor((received / totalBytes) * 100));
          onProgress?.('downloading', pct);
        }
      });

      nodeStream.on('error', err => fail(err));
      outStream.on('error', err => fail(err));
      outStream.on('finish', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      nodeStream.pipe(outStream);
    });

    onProgress?.('verifying', 100);
    const valid = await verifyFileSha256(partPath, expectedHash);
    if (!valid) {
      throw new Error('Kiểm tra toàn vẹn SHA-256 thất bại; file tải về không khớp.');
    }

    await fs.rm(finalPath, { force: true }).catch(() => {});
    await fs.rename(partPath, finalPath);
    return { vsixPath: finalPath, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** Coordinates update checks, banner state transitions, VSIX installation, and browser fallback. */
export class UpdateManager {
  private state: UpdateBannerState = { status: 'idle' };
  private checkInFlight: Promise<UpdateBannerState> | undefined;
  private checkInFlightForce = false;
  private checkedThisSession = false;

  constructor(private readonly host: UpdateHost) {}

  getState(): UpdateBannerState {
    return this.state;
  }

  private isSameState(a: UpdateBannerState, b: UpdateBannerState): boolean {
    if (a.status !== b.status) return false;
    if (a.status === 'idle' || a.status === 'checking') return true;
    if (a.status === 'available' && b.status === 'available') {
      return a.currentVersion === b.currentVersion && a.release.version === b.release.version;
    }
    if (a.status === 'installed' && b.status === 'installed') {
      return a.currentVersion === b.currentVersion && a.release.version === b.release.version;
    }
    return false;
  }

  private emit(next: UpdateBannerState): UpdateBannerState {
    const unchanged = this.isSameState(this.state, next);
    this.state = next;
    if (!unchanged) this.host.onStateChange(next);
    return next;
  }

  private now(): number {
    return this.host.now ? this.host.now() : Date.now();
  }

  private surfaceCachedRelease(release: ReleaseInfo | null | undefined, force: boolean, cache?: UpdateCache): UpdateBannerState {
    if (release && isNewerVersion(release.version, this.host.currentVersion)) {
      if (!force && cache?.dismissedVersion === release.version) {
        return this.emit({ status: 'idle' });
      }
      return this.emit({ status: 'available', currentVersion: this.host.currentVersion, release });
    }
    return this.emit({ status: 'idle' });
  }

  async checkForUpdates(options: { force?: boolean; bypassCache?: boolean; oncePerSession?: boolean } = {}): Promise<UpdateBannerState> {
    const force = Boolean(options.force);
    const shouldBypassCache = Boolean(options.bypassCache) && !(options.oncePerSession && this.checkedThisSession);
    if (
      this.state.status === 'downloading' ||
      this.state.status === 'installed' ||
      (!force && this.state.status === 'error')
    ) {
      return this.state;
    }
    if (!force && !this.host.autoCheckEnabled()) {
      return this.state;
    }

    const cache = this.host.getCache();
    const intervalMs = this.host.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    if (!force && !shouldBypassCache && cache && this.now() - cache.checkedAt < intervalMs) {
      return this.surfaceCachedRelease(cache.latest, false, cache);
    }

    if (this.checkInFlight) {
      if (!force || this.checkInFlightForce) return this.checkInFlight;
      await this.checkInFlight.catch(() => {});
      const after = this.getState();
      if (after.status === 'downloading' || after.status === 'installed') {
        return after;
      }
    }

    this.checkInFlightForce = force;
    this.checkInFlight = (async () => {
      if (force) this.emit({ status: 'checking' });
      try {
        const result = await fetchLatestRelease({
          etag: force ? undefined : cache?.etag,
          fetchImpl: this.host.fetchImpl,
          apiUrl: this.host.apiUrl,
          latestPageUrl: this.host.latestPageUrl,
          allowUnsafeHosts: this.host.allowUnsafeHosts,
        });

        const checkedAt = this.now();
        this.checkedThisSession = true;
        if (result.notModified) {
          const nextCache: UpdateCache = {
            ...(cache || {}),
            checkedAt,
            etag: result.etag,
          };
          await this.host.setCache(nextCache);
          return this.surfaceCachedRelease(nextCache.latest, force, nextCache);
        }

        const nextCache: UpdateCache = {
          ...(cache || {}),
          checkedAt,
          etag: result.etag,
          latest: result.release,
        };
        await this.host.setCache(nextCache);
        return this.surfaceCachedRelease(result.release, force, nextCache);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.host.log?.(`Check update failed: ${message}`);
        if (force) {
          return this.emit({
            status: 'error',
            currentVersion: this.host.currentVersion,
            message,
            releasesUrl: RELEASES_URL,
          });
        }
        return this.state;
      } finally {
        this.checkInFlight = undefined;
        this.checkInFlightForce = false;
      }
    })();

    return this.checkInFlight;
  }

  async installUpdate(): Promise<void> {
    if (this.state.status === 'downloading' || this.state.status === 'installed') return;
    if (this.host.isBusy()) {
      this.host.onBusyBlocked?.('Đang có tác vụ chạy; đợi hoàn tất hoặc bấm Dừng trước khi cập nhật.');
      return;
    }

    let release: ReleaseInfo | undefined =
      this.state.status === 'available' || this.state.status === 'error' ? this.state.release : undefined;

    if (!release) {
      const checked = await this.checkForUpdates({ force: true });
      if (checked.status !== 'available') return;
      release = checked.release;
    }

    this.emit({
      status: 'downloading',
      currentVersion: this.host.currentVersion,
      release,
      stage: 'downloading',
      percent: 0,
    });

    let cleanup: (() => Promise<void>) | undefined;
    try {
      const downloaded = await downloadAndVerifyVsix({
        release,
        storageDir: this.host.storageDir,
        fetchImpl: this.host.fetchImpl,
        allowUnsafeHosts: this.host.allowUnsafeHosts,
        onProgress: (stage, percent) => {
          this.emit({
            status: 'downloading',
            currentVersion: this.host.currentVersion,
            release: release!,
            stage,
            percent,
          });
        },
      });
      cleanup = downloaded.cleanup;

      this.emit({
        status: 'downloading',
        currentVersion: this.host.currentVersion,
        release,
        stage: 'installing',
      });
      await this.host.installVsix(downloaded.vsixPath);
      this.emit({
        status: 'installed',
        currentVersion: this.host.currentVersion,
        release,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.host.log?.(`Install update failed: ${message}`);
      this.emit({
        status: 'error',
        currentVersion: this.host.currentVersion,
        release,
        message,
        releasesUrl: release.releaseUrl || RELEASES_URL,
      });
    } finally {
      if (cleanup) await cleanup().catch(() => {});
    }
  }

  async reloadWindow(): Promise<void> {
    await this.host.reloadWindow();
  }

  async dismiss(): Promise<void> {
    if (this.state.status === 'downloading') return;
    if (this.state.status === 'available') {
      const cache = this.host.getCache() || { checkedAt: this.now() };
      await this.host.setCache({
        ...cache,
        dismissedVersion: this.state.release.version,
      });
    }
    this.emit({ status: 'idle' });
  }

  async openReleases(): Promise<void> {
    const candidate =
      this.state.status === 'available' || this.state.status === 'installed'
        ? this.state.release.releaseUrl
        : this.state.status === 'error'
          ? this.state.releasesUrl
          : RELEASES_URL;
    const url = isTrustedReleaseUrl(candidate, this.host.allowUnsafeHosts) ? candidate : RELEASES_URL;
    await this.host.openExternalUrl(url);
  }
}
