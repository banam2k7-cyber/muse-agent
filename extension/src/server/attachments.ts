import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';

export const MAX_ATTACHED_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_BODY_BYTES = 32 * 1024 * 1024;

export type AllowedImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export const IMAGE_MIME_EXT: Record<AllowedImageMime, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

export interface ImageUploadInput {
  name?: unknown;
  mime?: unknown;
  data_b64?: unknown;
}

export interface DecodedImage {
  name: string;
  mime: AllowedImageMime;
  bytes: Buffer;
}

export interface StagedImageRef {
  id: string;
  name: string;
  mime: AllowedImageMime;
  size: number;
}

function normalizeMime(raw: string): AllowedImageMime | null {
  const clean = raw.trim().toLowerCase().split(';')[0].trim();
  if (clean === 'image/jpg') return 'image/jpeg';
  if (clean === 'image/png' || clean === 'image/jpeg' || clean === 'image/webp' || clean === 'image/gif') {
    return clean;
  }
  return null;
}

function matchesMagicBytes(mime: AllowedImageMime, buf: Buffer): boolean {
  if (mime === 'image/png') {
    return buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mime === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return buf.length >= 12
      && buf.subarray(0, 4).toString('ascii') === 'RIFF'
      && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  if (mime === 'image/gif') {
    if (buf.length < 6) return false;
    const head = buf.subarray(0, 6).toString('ascii');
    return head === 'GIF87a' || head === 'GIF89a';
  }
  return false;
}

function sanitizeImageName(rawName: unknown, ext: string): string {
  const base = typeof rawName === 'string' ? path.basename(rawName.trim()) : '';
  const cleaned = base.replace(/[\r\n\t\0<>:"/\\|?*]+/g, '_').slice(0, 120).trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'image' + ext;
  return cleaned;
}

export function validateAndDecodeImage(item: ImageUploadInput): DecodedImage {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error('Dữ liệu ảnh đính kèm không hợp lệ');
  }
  if (typeof item.mime !== 'string') {
    throw new Error('Thiếu định dạng MIME của ảnh');
  }
  const mime = normalizeMime(item.mime);
  if (!mime) {
    throw new Error(`Định dạng ảnh không được hỗ trợ (${item.mime}). Chỉ hỗ trợ PNG, JPEG, WEBP, GIF.`);
  }
  if (typeof item.data_b64 !== 'string' || !item.data_b64.trim()) {
    throw new Error('Thiếu dữ liệu base64 của ảnh');
  }
  let rawB64 = item.data_b64.trim();
  const prefixMatch = rawB64.match(/^data:([^;]+);base64,(.+)$/is);
  if (prefixMatch) {
    const dataMime = normalizeMime(prefixMatch[1]);
    if (!dataMime || dataMime !== mime) {
      throw new Error('MIME của data URL không khớp với định dạng ảnh');
    }
    rawB64 = prefixMatch[2];
  }
  const compactB64 = rawB64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compactB64) || compactB64.length % 4 !== 0) {
    throw new Error('Dữ liệu base64 của ảnh không hợp lệ');
  }
  if (Math.floor((compactB64.length * 3) / 4) > MAX_IMAGE_BYTES + 4) {
    throw new Error(`Ảnh vượt quá giới hạn tối đa ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB`);
  }
  const bytes = Buffer.from(compactB64, 'base64');
  if (bytes.length < 6 || bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`Kích thước ảnh không hợp lệ (tối đa ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB)`);
  }
  if (!matchesMagicBytes(mime, bytes)) {
    throw new Error(`Nội dung ảnh không khớp với định dạng ${mime}`);
  }
  const ext = IMAGE_MIME_EXT[mime];
  return {
    name: sanitizeImageName(item.name, ext),
    mime,
    bytes,
  };
}

export function parseDataUrlImage(url: string, fallbackName = 'image'): DecodedImage {
  if (typeof url !== 'string') {
    throw new Error('image_url phải là chuỗi data:image/...;base64,...');
  }
  const match = url.trim().match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error('Chỉ hỗ trợ ảnh dạng data:image/(png|jpeg|webp|gif);base64,...');
  }
  const mime = normalizeMime(match[1]);
  if (!mime) {
    throw new Error('Định dạng ảnh trong data URL không được hỗ trợ');
  }
  return validateAndDecodeImage({
    name: `${fallbackName}${IMAGE_MIME_EXT[mime]}`,
    mime,
    data_b64: match[2],
  });
}

export class AttachmentStore {
  readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = path.resolve(dataDir, 'tmp-uploads');
    fsSync.mkdirSync(this.rootDir, { recursive: true });
  }

  async sweepExpired(maxAgeMs = 3600_000): Promise<void> {
    try {
      const now = Date.now();
      const entries = await fs.readdir(this.rootDir, { withFileTypes: true });
      for (const entry of entries) {
        const target = path.join(this.rootDir, entry.name);
        try {
          const stat = await fs.stat(target);
          if (now - stat.mtimeMs > maxAgeMs) {
            await fs.rm(target, { recursive: true, force: true });
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  async stageBatch(images: unknown): Promise<StagedImageRef[]> {
    if (!Array.isArray(images) || images.length < 1 || images.length > MAX_ATTACHED_IMAGES) {
      throw new Error(`Cần từ 1 đến ${MAX_ATTACHED_IMAGES} ảnh đính kèm`);
    }
    const decodedList = images.map(rawItem => validateAndDecodeImage(rawItem as ImageUploadInput));
    await fs.mkdir(this.rootDir, { recursive: true });
    const out: StagedImageRef[] = [];
    const writtenPaths: string[] = [];
    try {
      for (const decoded of decodedList) {
        const id = crypto.randomBytes(16).toString('hex');
        const ext = IMAGE_MIME_EXT[decoded.mime];
        const filePath = path.join(this.rootDir, `${id}${ext}`);
        await fs.writeFile(filePath, decoded.bytes);
        writtenPaths.push(filePath);
        out.push({
          id,
          name: decoded.name,
          mime: decoded.mime,
          size: decoded.bytes.length,
        });
      }
      return out;
    } catch (err) {
      for (const p of writtenPaths) {
        await fs.rm(p, { force: true }).catch(() => {});
      }
      throw err;
    }
  }

  resolveIds(refs: Array<{ id: string; mime: string }> | null | undefined): string[] {
    if (!refs || !refs.length) return [];
    const paths: string[] = [];
    for (const ref of refs) {
      if (!ref || typeof ref.id !== 'string' || !/^[a-f0-9]{16,64}$/.test(ref.id)) {
        throw new Error('Mã ảnh đính kèm không hợp lệ');
      }
      const mime = normalizeMime(String(ref.mime || ''));
      if (!mime) throw new Error('Định dạng ảnh đính kèm không hợp lệ');
      const target = path.resolve(this.rootDir, `${ref.id}${IMAGE_MIME_EXT[mime]}`);
      if (!target.startsWith(this.rootDir + path.sep)) {
        throw new Error('Đường dẫn ảnh đính kèm không hợp lệ');
      }
      if (!fsSync.existsSync(target)) {
        throw new Error(`Ảnh đính kèm "${ref.id}" đã hết hạn hoặc không còn tồn tại.`);
      }
      paths.push(target);
    }
    return paths;
  }

  async removeIds(refs: Array<{ id: string; mime: string }> | null | undefined): Promise<void> {
    if (!refs || !refs.length) return;
    for (const ref of refs) {
      try {
        if (!ref || typeof ref.id !== 'string' || !/^[a-f0-9]{16,64}$/.test(ref.id)) continue;
        const mime = normalizeMime(String(ref.mime || ''));
        if (!mime) continue;
        const target = path.resolve(this.rootDir, `${ref.id}${IMAGE_MIME_EXT[mime]}`);
        if (target.startsWith(this.rootDir + path.sep)) {
          await fs.rm(target, { force: true });
        }
      } catch { /* ignore */ }
    }
  }

  async stageTempDir(decodedImages: DecodedImage[]): Promise<{ dir: string; paths: string[] }> {
    if (!decodedImages.length) return { dir: '', paths: [] };
    if (decodedImages.length > MAX_ATTACHED_IMAGES) {
      throw new Error(`Tối đa ${MAX_ATTACHED_IMAGES} ảnh đính kèm mỗi lượt`);
    }
    const dir = path.join(this.rootDir, `req-${crypto.randomUUID()}`);
    await fs.mkdir(dir, { recursive: true });
    const paths: string[] = [];
    try {
      for (let i = 0; i < decodedImages.length; i++) {
        const img = decodedImages[i];
        const ext = IMAGE_MIME_EXT[img.mime];
        const filePath = path.join(dir, `${i + 1}-${crypto.randomBytes(6).toString('hex')}${ext}`);
        await fs.writeFile(filePath, img.bytes);
        paths.push(filePath);
      }
      return { dir, paths };
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
}
