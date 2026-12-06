"""Local settings. Browser login stays in a dedicated Playwright profile."""
import json
import os
import secrets
import sys
import threading
import uuid
from pathlib import Path

from pydantic import BaseModel, Field, field_validator


class BrowserSettings(BaseModel):
    url: str = "https://muse.ai/thread/new"
    input_selector: str = 'textarea[aria-label="Message"]'
    send_selector: str = 'button[aria-label="Send"]'
    response_selector: str = '[data-message-role="assistant"] [data-hatch-assistant-message-body]'
    stop_selector: str = 'button[aria-label="Stop"]'
    timeout_seconds: int = Field(default=180, ge=10, le=600)
    stable_seconds: float = Field(default=4, ge=1, le=20)
    headless: bool = False

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        from urllib.parse import urlparse
        if value and (urlparse(value).scheme not in {"http", "https"} or not urlparse(value).hostname):
            raise ValueError("URL phải bắt đầu bằng http:// hoặc https://")
        return value


def default_data_dir() -> Path:
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "MuseAgent"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "MuseAgent"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "MuseAgent"


class Settings:
    def __init__(self, data_dir: Path | None = None):
        env_dir = os.environ.get("MUSE_AGENT_DATA_DIR")
        self.data_dir = data_dir or (Path(env_dir) if env_dir else default_data_dir())
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.token_path = self.data_dir / "auth-token"
        if not self.token_path.exists():
            try:
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
                fd = os.open(str(self.token_path), flags, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as file:
                    file.write(secrets.token_urlsafe(32))
            except FileExistsError:
                pass
        self.token = self.token_path.read_text(encoding="utf-8").strip()
        if len(self.token) < 32:
            raise ValueError("Token local không hợp lệ; cần ít nhất 32 ký tự")
        self.browser_path = self.data_dir / "browser.json"
        self.browser = BrowserSettings.model_validate_json(self.browser_path.read_text("utf-8")) if self.browser_path.exists() else BrowserSettings()

    def save_browser(self, settings: BrowserSettings) -> None:
        with self._lock:
            tmp = self.browser_path.with_name(f"browser.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
            with tmp.open("w", encoding="utf-8") as handle:
                handle.write(json.dumps(settings.model_dump(), ensure_ascii=False, indent=2))
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.browser_path)
            self.browser = settings
