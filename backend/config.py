"""Local settings. Browser login stays in a dedicated Playwright profile."""
import json
import os
import secrets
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

    @field_validator("url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        from urllib.parse import urlparse
        if value and (urlparse(value).scheme not in {"http", "https"} or not urlparse(value).hostname):
            raise ValueError("URL phải bắt đầu bằng http:// hoặc https://")
        return value


class Settings:
    def __init__(self, data_dir: Path | None = None):
        default = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local" / "share")) / "MuseAgent"
        self.data_dir = data_dir or Path(os.environ.get("MUSE_AGENT_DATA_DIR", default))
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.token_path = self.data_dir / "auth-token"
        if not self.token_path.exists():
            with self.token_path.open("x", encoding="utf-8") as file:
                file.write(secrets.token_urlsafe(32))
        self.token = self.token_path.read_text(encoding="utf-8").strip()
        if len(self.token) < 32:
            raise ValueError("Token local không hợp lệ; cần ít nhất 32 ký tự")
        self.browser_path = self.data_dir / "browser.json"
        self.browser = BrowserSettings.model_validate_json(self.browser_path.read_text("utf-8")) if self.browser_path.exists() else BrowserSettings()

    def save_browser(self, settings: BrowserSettings) -> None:
        tmp = self.browser_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(settings.model_dump(), ensure_ascii=False, indent=2), "utf-8")
        tmp.replace(self.browser_path)
        self.browser = settings
