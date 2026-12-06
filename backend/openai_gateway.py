"""OpenAI-compatible /v1/models and /v1/chat/completions helpers."""
from dataclasses import dataclass
import json

from .attachments import DecodedImage, MAX_ATTACHED_IMAGES, parse_data_url_image

OPENAI_MODELS = ("muse-spark", "muse-browser")
MAX_PROMPT_CHARS = 48000


@dataclass
class ParsedOpenAiRequest:
    model: str
    prompt: str
    decoded_images: list[DecodedImage]
    stream: bool
    include_usage: bool


def build_models_response() -> dict:
    return {
        "object": "list",
        "data": [
            {
                "id": model_id,
                "object": "model",
                "created": 1700000000,
                "owned_by": "muse-local",
            }
            for model_id in OPENAI_MODELS
        ],
    }


def format_openai_error(
    message: str,
    err_type: str = "invalid_request_error",
    code: str | None = None,
) -> dict:
    err = {"message": message, "type": err_type}
    if code:
        err["code"] = code
    return {"error": err}


def _extract_message_parts(raw_content, decoded_images: list[DecodedImage]) -> str:
    if isinstance(raw_content, str):
        return raw_content
    if not isinstance(raw_content, list):
        raise ValueError("Trường content của mỗi message phải là chuỗi hoặc mảng content blocks")
    text_parts: list[str] = []
    for block in raw_content:
        if not isinstance(block, dict):
            raise ValueError("Content block không hợp lệ")
        kind = block.get("type")
        if kind == "text":
            text = block.get("text")
            if not isinstance(text, str):
                raise ValueError('Block type="text" cần chuỗi text')
            if text:
                text_parts.append(text)
        elif kind == "image_url":
            if len(decoded_images) >= MAX_ATTACHED_IMAGES:
                raise ValueError(f"Tối đa {MAX_ATTACHED_IMAGES} ảnh đính kèm mỗi yêu cầu")
            image_url = block.get("image_url")
            raw_url = image_url.get("url") if isinstance(image_url, dict) else image_url
            if not isinstance(raw_url, str):
                raise ValueError('Block type="image_url" cần trường url dạng data:image/...;base64,...')
            decoded_images.append(parse_data_url_image(raw_url, f"openai-image-{len(decoded_images) + 1}"))
        else:
            raise ValueError(f"Loại content block không được hỗ trợ: {kind or 'unknown'}")
    return "\n".join(text_parts)


def parse_chat_completion_request(body) -> ParsedOpenAiRequest:
    if not isinstance(body, dict):
        raise ValueError("Body JSON phải là đối tượng")
    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        raise ValueError("Trường messages phải là mảng không rỗng")
    raw_model = body.get("model")
    model = raw_model.strip()[:120] if isinstance(raw_model, str) and raw_model.strip() else "muse-spark"
    stream = bool(body.get("stream"))
    stream_opts = body.get("stream_options")
    include_usage = bool(stream_opts.get("include_usage")) if isinstance(stream_opts, dict) else False

    decoded_images: list[DecodedImage] = []
    formatted: list[tuple[str, str]] = []
    allowed_roles = {"system", "developer", "user", "assistant"}

    for msg in messages:
        if not isinstance(msg, dict):
            raise ValueError("Mỗi phần tử trong messages phải là object")
        role = str(msg.get("role") or "").strip().lower()
        if role not in allowed_roles:
            raise ValueError(f"Vai trò message không hợp lệ: {role or '(trống)'}")
        raw_content = msg.get("content")
        text = _extract_message_parts("" if raw_content is None else raw_content, decoded_images).strip()
        if text:
            formatted.append((role, text))

    if len(formatted) == 1 and formatted[0][0] == "user":
        prompt = formatted[0][1]
    elif not formatted and decoded_images:
        prompt = "Please analyze the attached image(s)."
    elif not formatted:
        raise ValueError("Không có nội dung văn bản hoặc ảnh trong messages")
    else:
        label_map = {"system": "System", "developer": "System", "user": "User", "assistant": "Assistant"}
        lines = [f"{label_map.get(r, 'User')}: {t}" for r, t in formatted]
        if formatted[-1][0] != "assistant":
            lines.append("Assistant:")
        prompt = "\n\n".join(lines)

    if len(prompt) > MAX_PROMPT_CHARS:
        raise ValueError(f"Nội dung prompt vượt quá giới hạn {MAX_PROMPT_CHARS} ký tự")

    return ParsedOpenAiRequest(
        model=model,
        prompt=prompt,
        decoded_images=decoded_images,
        stream=stream,
        include_usage=include_usage,
    )


def format_completion_response(
    completion_id: str,
    created: int,
    model: str,
    content: str,
    usage: dict,
) -> dict:
    return {
        "id": completion_id,
        "object": "chat.completion",
        "created": created,
        "model": model,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": content},
                "finish_reason": "stop",
            }
        ],
        "usage": usage,
    }


def format_stream_chunk(
    completion_id: str,
    created: int,
    model: str,
    delta: dict | None = None,
    finish_reason: str | None = None,
    usage: dict | None = None,
) -> str:
    choices = []
    if delta is not None or finish_reason is not None:
        choices = [
            {
                "index": 0,
                "delta": delta if delta is not None else {},
                "finish_reason": finish_reason,
            }
        ]
    payload: dict = {
        "id": completion_id,
        "object": "chat.completion.chunk",
        "created": created,
        "model": model,
        "choices": choices,
    }
    if usage is not None:
        payload["usage"] = usage
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
