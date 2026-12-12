import { redactSecrets } from './redact.js';

export type McpTextBlock = { type: 'text'; text: string };
export type McpImageBlock = { type: 'image'; data: string; mimeType: string };
export type McpContentBlock = McpTextBlock | McpImageBlock;

export type McpToolResponse = {
  content: McpContentBlock[];
  structuredContent?: Record<string, unknown>;
};

export interface McpFormatOptions {
  redact?: boolean;
  structuredContent?: boolean;
}

export type NormalizedResult =
  | { kind: 'raw_text'; text: string; metadata: Record<string, unknown> }
  | { kind: 'screen'; metadata: Record<string, unknown>; images: McpImageBlock[] }
  | { kind: 'image'; metadata: Record<string, unknown>; image?: McpImageBlock; includeMetaText: boolean }
  | { kind: 'batch'; metadata: Record<string, unknown>; images: McpImageBlock[] }
  | { kind: 'json'; metadata: Record<string, unknown>; images: McpImageBlock[] };

const COMPACT_COMMANDS = new Set(['snapshot', 'snapshot_diff', 'find_elements']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isImagePayload(value: unknown): value is Record<string, unknown> & { mimeType: string; data?: string } {
  if (!isRecord(value)) return false;
  return typeof value.mimeType === 'string' && value.mimeType.startsWith('image/');
}

function isScreenFrame(value: unknown): value is Record<string, unknown> & { data: string; mimeType: string } {
  return isImagePayload(value) && typeof value.data === 'string';
}

function isScreenPayload(value: unknown): value is Record<string, unknown> & { frames: unknown[] } {
  return isRecord(value) && Array.isArray(value.frames) && value.frames.every(isScreenFrame);
}

function buildImageMetadata(image: Record<string, unknown>): {
  rawMeta: Record<string, unknown>;
  hasExtraMeta: boolean;
} {
  const rawMeta: Record<string, unknown> = {
    mimeType: typeof image.mimeType === 'string' ? image.mimeType : 'image/png',
    unchanged: image.unchanged === true,
  };
  let hasExtraMeta = false;
  if (image.path !== undefined) {
    rawMeta.path = image.path;
    hasExtraMeta = true;
  }
  if (image.hash !== undefined) {
    rawMeta.hash = image.hash;
    hasExtraMeta = true;
  }
  if (image.annotations !== undefined) {
    rawMeta.annotations = image.annotations;
    hasExtraMeta = true;
  }
  return { rawMeta, hasExtraMeta };
}

function extractImagesRecursive(value: unknown, images: McpImageBlock[], seen: WeakSet<object>): unknown {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => extractImagesRecursive(item, images, seen));
    }
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.frames) && obj.frames.some(isScreenFrame)) {
      const imageIndices: number[] = [];
      const strippedFrames = obj.frames.map(frame => {
        if (isScreenFrame(frame)) {
          if (frame.data.length > 0) {
            imageIndices.push(images.length);
            images.push({ type: 'image', data: frame.data, mimeType: frame.mimeType });
          }
          const { data: _data, path: _path, ...rest } = frame;
          return extractImagesRecursive(rest, images, seen);
        }
        return extractImagesRecursive(frame, images, seen);
      });
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(obj)) {
        out[key] = key === 'frames' ? strippedFrames : extractImagesRecursive(entry, images, seen);
      }
      out.imageIndices = imageIndices;
      return out;
    }
    if (isImagePayload(obj)) {
      const { data, ...rest } = obj;
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(rest)) {
        out[key] = extractImagesRecursive(entry, images, seen);
      }
      if (obj.unchanged !== true && typeof data === 'string' && data.length > 0) {
        const imageIndex = images.length;
        images.push({ type: 'image', data, mimeType: obj.mimeType });
        out.unchanged = false;
        out.imageIndex = imageIndex;
      } else if (obj.unchanged === true) {
        out.unchanged = true;
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(obj)) {
      out[key] = extractImagesRecursive(entry, images, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function normalizeMcpResult(name: string, result: object, redact = true): NormalizedResult {
  if (name === 'screen' && isScreenPayload(result)) {
    const images: McpImageBlock[] = [];
    const strippedFrames = result.frames.map(frame => {
      if (isScreenFrame(frame)) {
        if (frame.data.length > 0) {
          images.push({ type: 'image', data: frame.data, mimeType: frame.mimeType });
        }
        const { data: _data, path: _path, ...rest } = frame;
        return rest;
      }
      return frame;
    });
    const rawMetadata = { ...result, frames: strippedFrames };
    const metadata = (redact ? redactSecrets(rawMetadata) : rawMetadata) as Record<string, unknown>;
    return { kind: 'screen', metadata, images };
  }

  if (name === 'screenshot' || name === 'take_screenshot') {
    const record = result as Record<string, unknown>;
    const { rawMeta, hasExtraMeta } = buildImageMetadata(record);
    const metadata = (redact ? redactSecrets(rawMeta) : rawMeta) as Record<string, unknown>;
    const data = typeof record.data === 'string' ? record.data : undefined;
    if (record.unchanged === true || !data) {
      return { kind: 'image', metadata, includeMetaText: true };
    }
    const mimeType = typeof metadata.mimeType === 'string' ? metadata.mimeType : 'image/png';
    return {
      kind: 'image',
      metadata,
      image: { type: 'image', data, mimeType },
      includeMetaText: hasExtraMeta,
    };
  }

  if (COMPACT_COMMANDS.has(name) && isRecord(result) && typeof result.compact === 'string') {
    const metadata = (redact ? redactSecrets(result) : result) as Record<string, unknown>;
    const text = typeof metadata.compact === 'string' ? metadata.compact : '';
    return { kind: 'raw_text', text, metadata };
  }

  if (name === 'read' && isRecord(result) && typeof result.text === 'string') {
    const metadata = (redact ? redactSecrets(result) : result) as Record<string, unknown>;
    const text = typeof metadata.text === 'string' ? metadata.text : '';
    return { kind: 'raw_text', text, metadata };
  }

  if (name === 'batch_execute') {
    const images: McpImageBlock[] = [];
    const stripped = extractImagesRecursive(result, images, new WeakSet()) as Record<string, unknown>;
    const metadata = (redact ? redactSecrets(stripped) : stripped) as Record<string, unknown>;
    return { kind: 'batch', metadata, images };
  }

  const images: McpImageBlock[] = [];
  const stripped = extractImagesRecursive(result, images, new WeakSet()) as Record<string, unknown>;
  const metadata = (redact ? redactSecrets(stripped) : stripped) as Record<string, unknown>;
  return { kind: 'json', metadata, images };
}

export function formatMcpResult(name: string, result: object, options: McpFormatOptions = {}): McpToolResponse {
  const redact = options.redact !== false;
  const includeStructuredContent = options.structuredContent !== false;
  const normalized = normalizeMcpResult(name, result, redact);

  let content: McpContentBlock[];
  switch (normalized.kind) {
    case 'raw_text':
      content = [{ type: 'text', text: normalized.text }];
      break;
    case 'screen':
      content = [{ type: 'text', text: JSON.stringify(normalized.metadata) }, ...normalized.images];
      break;
    case 'image':
      if (normalized.image) {
        content = [
          normalized.image,
          ...(normalized.includeMetaText ? [{ type: 'text' as const, text: JSON.stringify(normalized.metadata) }] : []),
        ];
      } else {
        content = [{ type: 'text', text: JSON.stringify(normalized.metadata) }];
      }
      break;
    case 'batch':
    case 'json':
      content = [{ type: 'text', text: JSON.stringify(normalized.metadata) }, ...normalized.images];
      break;
  }

  return includeStructuredContent ? { content, structuredContent: normalized.metadata } : { content };
}
