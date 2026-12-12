/**
 * Lightweight secret redaction for MCP/CLI/report/trajectory/cache outputs.
 * Pure leaf module with zero Node builtins so it bundles cleanly for Workers.
 * Masks Bearer/Basic auth, URL credentials & secret query params, JWTs, API/cloud keys,
 * PEM private key blocks, and sensitive object keys without altering ordinary browser data.
 */

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  // Multiline PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  // Authorization Bearer tokens (case-insensitive, 12+ chars)
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]'],
  // Authorization Token headers (case-insensitive, 8+ chars)
  [/(\b(?:Proxy-)?Authorization\s*:\s*Token\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
  // HTTP Basic credentials (case-insensitive, 8+ chars)
  [/\bBasic\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Basic [REDACTED]'],
  // URL user:pass@ userinfo
  [/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]+):([^/\s@?#]+)@/gi, '$1[REDACTED]@'],
  // Sensitive URL query and OAuth fragment parameters
  [
    /([?&#](?:api_key|apikey|access_token|id_token|refresh_token|auth_token|token|secret|password|passwd|client_secret|session_id|sig|signature|x-api-key)=)[^&#\s"'<>]+/gi,
    '$1[REDACTED]',
  ],
  // JWTs (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]'],
  // OpenAI / Anthropic / Stripe-like hyphenated secret keys
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]'],
  // Stripe underscore secret, restricted, and webhook signing keys
  [/\b(?:(?:sk|rk)_(?:live|test)_|whsec_)[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_API_KEY]'],
  // Google API keys
  [/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED_API_KEY]'],
  // GitHub classic & fine-grained tokens
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_TOKEN]'],
  // AWS access key IDs (IAM AKIA & STS ASIA)
  [/\bA(?:KIA|SIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  // Slack tokens
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_TOKEN]'],
];

const SENSITIVE_OBJECT_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api_key',
  'apikey',
  'password',
  'passwd',
  'secret',
  'client_secret',
  'clientsecret',
  'token',
  'session_token',
  'sessiontoken',
  'id_token',
  'idtoken',
  'auth_token',
  'authtoken',
  'x_csrf_token',
  'xcsrftoken',
  'x-csrf-token',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'private_key',
  'privatekey',
]);

/** Masks known secret token patterns in a string. */
export function redactString(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Recursively masks known secret token patterns and sensitive object keys in JSON-compatible values. */
function redactSecretsInner(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map(item => redactSecretsInner(item, seen));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_OBJECT_KEYS.has(key.toLowerCase())) {
        if (typeof entry === 'string') {
          out[key] = '[REDACTED]';
          continue;
        }
        if (Array.isArray(entry) && entry.every(item => typeof item === 'string')) {
          out[key] = entry.map(() => '[REDACTED]');
          continue;
        }
      }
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
