"""Validated temporary image attachment staging for Muse browser uploads."""
import base64
from dataclasses import dataclass
from pathlib import Path
import re
import shutil
import time
import uuid

MAX_ATTACHED_IMAGES = 4
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_ATTACHMENT_BODY_BYTES = 32 * 1024 * 1024

IMAGE_MIME_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
}

_DATA_URL_RE = re.compile(r"^data:(image/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$", re.I)
_HEX_ID_RE = re.compile(r"^[a-f0-9]{16,64}$")


@dataclass
class DecodedImage:
    name: str
    mime: str
    data: bytes


def normalize_mime(raw: str) -> str | None:
    clean = (raw or "").strip().lower().split(";", 1)[0].strip()
    if clean == "image/jpg":
        return "image/jpeg"
    if clean in IMAGE_MIME_EXT:
        return clean
    return None


def _matches_magic_bytes(mime: str, data: bytes) -> bool:
    if mime == "image/png":
        return len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n"
    if mime == "image/jpeg":
        return len(data) >= 3 and data[:3] == b"\xff\xd8\xff"
    if mime == "image/webp":
        return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
    if mime == "image/gif":
        return len(data) >= 6 and data[:6] in (b"GIF87a", b"GIF89a")
    return False


def _sanitize_name(raw_name, ext: str) -> str:
    base = Path(str(raw_name).strip()).name if isinstance(raw_name, str) and raw_name.strip() else ""
    cleaned = re.sub(r'[\r\n\t\0<>:"/\\|?*]+', "_", base)[:120].strip()
    if not cleaned or cleaned in {".", ".."}:
        return f"image{ext}"
    return cleaned


def validate_and_decode_image(item: dict) -> DecodedImage:
    if not isinstance(item, dict):
        raise ValueError("Dữ liệu ảnh đính kèm không hợp lệ")
    raw_mime = item.get("mime")
    if not isinstance(raw_mime, str):
        raise ValueError("Thiếu định dạng MIME của ảnh")
    mime = normalize_mime(raw_mime)
    if not mime:
        raise ValueError(f"Định dạng ảnh không được hỗ trợ ({raw_mime}). Chỉ hỗ trợ PNG, JPEG, WEBP, GIF.")
    raw_b64 = item.get("data_b64")
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        raise ValueError("Thiếu dữ liệu base64 của ảnh")
    text = raw_b64.strip()
    prefix = re.match(r"^data:([^;]+);base64,(.+)$", text, re.I | re.S)
    if prefix:
        data_mime = normalize_mime(prefix.group(1))
        if not data_mime or data_mime != mime:
            raise ValueError("MIME của data URL không khớp với định dạng ảnh")
        text = prefix.group(2)
    compact = re.sub(r"\s+", "", text)
    if not compact or len(compact) % 4 != 0 or not re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", compact):
        raise ValueError("Dữ liệu base64 của ảnh không hợp lệ")
    if (len(compact) * 3) // 4 > MAX_IMAGE_BYTES + 4:
        raise ValueError(f"Ảnh vượt quá giới hạn tối đa {MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    try:
        data = base64.b64decode(compact, validate=True)
    except Exception as exc:
        raise ValueError("Dữ liệu base64 của ảnh không hợp lệ") from exc
    if len(data) < 6 or len(data) > MAX_IMAGE_BYTES:
        raise ValueError(f"Kích thước ảnh không hợp lệ (tối đa {MAX_IMAGE_BYTES // (1024 * 1024)} MB)")
    if not _matches_magic_bytes(mime, data):
        raise ValueError(f"Nội dung ảnh không khớp với định dạng {mime}")
    ext = IMAGE_MIME_EXT[mime]
    return DecodedImage(name=_sanitize_name(item.get("name"), ext), mime=mime, data=data)


def parse_data_url_image(url: str, fallback_name: str = "image") -> DecodedImage:
    if not isinstance(url, str):
        raise ValueError("image_url phải là chuỗi data:image/...;base64,...")
    m = _DATA_URL_RE.match(url.strip())
    if not m:
        raise ValueError("Chỉ hỗ trợ ảnh dạng data:image/(png|jpeg|webp|gif);base64,...")
    mime = normalize_mime(m.group(1))
    if not mime:
        raise ValueError("Định dạng ảnh trong data URL không được hỗ trợ")
    return validate_and_decode_image(
        {
            "name": f"{fallback_name}{IMAGE_MIME_EXT[mime]}",
            "mime": mime,
            "data_b64": m.group(2),
        }
    )


class AttachmentStore:
    def __init__(self, data_dir: Path):
        self.root_dir = Path(data_dir).resolve() / "tmp-uploads"
        self.root_dir.mkdir(parents=True, exist_ok=True)

    def sweep_expired(self, max_age_seconds: float = 3600.0) -> None:
        try:
            now = time.time()
            for entry in self.root_dir.iterdir():
                try:
                    if now - entry.stat().st_mtime > max_age_seconds:
                        if entry.is_dir():
                            shutil.rmtree(entry, ignore_errors=True)
                        else:
                            entry.unlink(missing_ok=True)
                except Exception:
                    pass
        except Exception:
            pass

    def stage_batch(self, images) -> list[dict]:
        if not isinstance(images, list) or not (1 <= len(images) <= MAX_ATTACHED_IMAGES):
            raise ValueError(f"Cần từ 1 đến {MAX_ATTACHED_IMAGES} ảnh đính kèm")
        decoded_list = [validate_and_decode_image(raw_item) for raw_item in images]
        self.root_dir.mkdir(parents=True, exist_ok=True)
        out: list[dict] = []
        written: list[Path] = []
        try:
            for decoded in decoded_list:
                img_id = uuid.uuid4().hex
                ext = IMAGE_MIME_EXT[decoded.mime]
                target = self.root_dir / f"{img_id}{ext}"
                target.write_bytes(decoded.data)
                written.append(target)
                out.append(
                    {
                        "id": img_id,
                        "name": decoded.name,
                        "mime": decoded.mime,
                        "size": len(decoded.data),
                    }
                )
            return out
        except Exception:
            for p in written:
                p.unlink(missing_ok=True)
            raise

    def resolve_ids(self, refs) -> list[str]:
        if not refs:
            return []
        paths: list[str] = []
        for ref in refs:
            img_id = ref.get("id") if isinstance(ref, dict) else getattr(ref, "id", None)
            raw_mime = ref.get("mime") if isinstance(ref, dict) else getattr(ref, "mime", None)
            if not isinstance(img_id, str) or not _HEX_ID_RE.fullmatch(img_id):
                raise ValueError("Mã ảnh đính kèm không hợp lệ")
            mime = normalize_mime(str(raw_mime or ""))
            if not mime:
                raise ValueError("Định dạng ảnh đính kèm không hợp lệ")
            target = (self.root_dir / f"{img_id}{IMAGE_MIME_EXT[mime]}").resolve()
            if self.root_dir not in target.parents:
                raise ValueError("Đường dẫn ảnh đính kèm không hợp lệ")
            if not target.exists():
                raise ValueError(f'Ảnh đính kèm "{img_id}" đã hết hạn hoặc không còn tồn tại.')
            paths.append(str(target))
        return paths

    def remove_ids(self, refs) -> None:
        if not refs:
            return
        for ref in refs:
            try:
                img_id = ref.get("id") if isinstance(ref, dict) else getattr(ref, "id", None)
                raw_mime = ref.get("mime") if isinstance(ref, dict) else getattr(ref, "mime", None)
                if not isinstance(img_id, str) or not _HEX_ID_RE.fullmatch(img_id):
                    continue
                mime = normalize_mime(str(raw_mime or ""))
                if not mime:
                    continue
                target = (self.root_dir / f"{img_id}{IMAGE_MIME_EXT[mime]}").resolve()
                if self.root_dir in target.parents:
                    target.unlink(missing_ok=True)
            except Exception:
                pass

    def stage_temp_dir(self, decoded_images: list[DecodedImage]) -> tuple[Path | None, list[str]]:
        if not decoded_images:
            return None, []
        if len(decoded_images) > MAX_ATTACHED_IMAGES:
            raise ValueError(f"Tối đa {MAX_ATTACHED_IMAGES} ảnh đính kèm mỗi lượt")
        req_dir = self.root_dir / f"req-{uuid.uuid4().hex}"
        req_dir.mkdir(parents=True, exist_ok=True)
        paths: list[str] = []
        try:
            for idx, img in enumerate(decoded_images):
                ext = IMAGE_MIME_EXT[img.mime]
                target = req_dir / f"{idx + 1}-{uuid.uuid4().hex[:12]}{ext}"
                target.write_bytes(img.data)
                paths.append(str(target))
            return req_dir, paths
        except Exception:
            shutil.rmtree(req_dir, ignore_errors=True)
            raise
