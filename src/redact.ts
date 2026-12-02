/**
 * Lightweight secret redaction for MCP/CLI text outputs.
 * Masks Bearer tokens, JWTs, and common API key formats without altering ordinary browser data.
 */

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  // Authorization Bearer tokens (12+ chars)
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/g, 'Bearer [REDACTED]'],
  // JWTs (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]'],
  // OpenAI / Anthropic / Stripe-like secret keys
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]'],
  // GitHub classic & fine-grained tokens
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]'],
  // AWS access key IDs
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  // Slack tokens
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]'],
];

/** Masks known secret token patterns in a string. */
export function redactString(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Recursively masks known secret token patterns in JSON-compatible values. */
function redactSecretsInner(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => redactSecretsInner(item, seen));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactSecretsInner(entry, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactSecrets<T>(value: T): T {
  return redactSecretsInner(value, new WeakSet()) as T;
}
