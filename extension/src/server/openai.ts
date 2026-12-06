import { type DecodedImage, MAX_ATTACHED_IMAGES, parseDataUrlImage } from './attachments';

export const OPENAI_MODELS = ['muse-spark', 'muse-browser'] as const;
const MAX_PROMPT_CHARS = 48000;

export interface ParsedOpenAiRequest {
  model: string;
  prompt: string;
  decodedImages: DecodedImage[];
  stream: boolean;
  includeUsage: boolean;
}

export function buildModelsResponse(): Record<string, unknown> {
  return {
    object: 'list',
    data: OPENAI_MODELS.map(id => ({
      id,
      object: 'model',
      created: 1700000000,
      owned_by: 'muse-local',
    })),
  };
}

export function formatOpenAiError(
  message: string,
  type = 'invalid_request_error',
  code: string | null = null,
): Record<string, unknown> {
  return {
    error: {
      message,
      type,
      ...(code ? { code } : {}),
    },
  };
}

function extractMessageParts(
  rawContent: unknown,
  decodedImages: DecodedImage[],
): string {
  if (typeof rawContent === 'string') return rawContent;
  if (!Array.isArray(rawContent)) {
    throw new Error('Trường content của mỗi message phải là chuỗi hoặc mảng content blocks');
  }
  const textParts: string[] = [];
  for (const block of rawContent) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      throw new Error('Content block không hợp lệ');
    }
    const item = block as Record<string, unknown>;
    if (item.type === 'text') {
      if (typeof item.text !== 'string') throw new Error('Block type="text" cần chuỗi text');
      if (item.text) textParts.push(item.text);
    } else if (item.type === 'image_url') {
      if (decodedImages.length >= MAX_ATTACHED_IMAGES) {
        throw new Error(`Tối đa ${MAX_ATTACHED_IMAGES} ảnh đính kèm mỗi yêu cầu`);
      }
      const rawUrl = typeof item.image_url === 'string'
        ? item.image_url
        : (item.image_url && typeof item.image_url === 'object' ? (item.image_url as Record<string, unknown>).url : undefined);
      if (typeof rawUrl !== 'string') {
        throw new Error('Block type="image_url" cần trường url dạng data:image/...;base64,...');
      }
      decodedImages.push(parseDataUrlImage(rawUrl, `openai-image-${decodedImages.length + 1}`));
    } else {
      throw new Error(`Loại content block không được hỗ trợ: ${String(item.type || 'unknown')}`);
    }
  }
  return textParts.join('\n');
}

export function parseChatCompletionRequest(body: unknown): ParsedOpenAiRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Body JSON phải là đối tượng');
  }
  const obj = body as Record<string, unknown>;
  if (!Array.isArray(obj.messages) || obj.messages.length === 0) {
    throw new Error('Trường messages phải là mảng không rỗng');
  }
  const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim().slice(0, 120) : 'muse-spark';
  const stream = Boolean(obj.stream);
  const streamOpts = obj.stream_options && typeof obj.stream_options === 'object' && !Array.isArray(obj.stream_options)
    ? (obj.stream_options as Record<string, unknown>)
    : null;
  const includeUsage = Boolean(streamOpts?.include_usage);

  const decodedImages: DecodedImage[] = [];
  const formatted: Array<{ role: string; text: string }> = [];
  const allowedRoles = new Set(['system', 'developer', 'user', 'assistant']);

  for (const msg of obj.messages) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      throw new Error('Mỗi phần tử trong messages phải là object');
    }
    const item = msg as Record<string, unknown>;
    const role = typeof item.role === 'string' ? item.role.trim().toLowerCase() : '';
    if (!allowedRoles.has(role)) {
      throw new Error(`Vai trò message không hợp lệ: ${role || '(trống)'}`);
    }
    const text = extractMessageParts(item.content ?? '', decodedImages).trim();
    if (text) formatted.push({ role, text });
  }

  let prompt: string;
  if (formatted.length === 1 && formatted[0].role === 'user') {
    prompt = formatted[0].text;
  } else if (formatted.length === 0 && decodedImages.length > 0) {
    prompt = 'Please analyze the attached image(s).';
  } else if (formatted.length === 0) {
    throw new Error('Không có nội dung văn bản hoặc ảnh trong messages');
  } else {
    const labelMap: Record<string, string> = {
      system: 'System',
      developer: 'System',
      user: 'User',
      assistant: 'Assistant',
    };
    const lines = formatted.map(m => `${labelMap[m.role] || 'User'}: ${m.text}`);
    if (formatted[formatted.length - 1].role !== 'assistant') {
      lines.push('Assistant:');
    }
    prompt = lines.join('\n\n');
  }

  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new Error(`Nội dung prompt vượt quá giới hạn ${MAX_PROMPT_CHARS} ký tự`);
  }

  return { model, prompt, decodedImages, stream, includeUsage };
}

export function formatCompletionResponse(params: {
  id: string;
  created: number;
  model: string;
  content: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}): Record<string, unknown> {
  return {
    id: params.id,
    object: 'chat.completion',
    created: params.created,
    model: params.model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: params.content },
        finish_reason: 'stop',
      },
    ],
    usage: params.usage,
  };
}

export function formatStreamChunk(params: {
  id: string;
  created: number;
  model: string;
  delta?: Record<string, unknown>;
  finishReason?: string | null;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
}): string {
  const payload: Record<string, unknown> = {
    id: params.id,
    object: 'chat.completion.chunk',
    created: params.created,
    model: params.model,
    choices: params.delta !== undefined || params.finishReason !== undefined
      ? [
          {
            index: 0,
            delta: params.delta ?? {},
            finish_reason: params.finishReason ?? null,
          },
        ]
      : [],
  };
  if (params.usage) payload.usage = params.usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}
