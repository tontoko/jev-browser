import { createHash } from 'node:crypto';
import { wireDecisionRequest, type DecisionEngine, type DecisionRequest, type DecisionResult } from './decision.js';
import { redactString } from './redact.js';

export interface CacheNormalizer {
  pattern: RegExp;
  replacement: string;
}

export interface CacheNormalizeOptions {
  /** Normalize ephemeral ports on localhost / 127.0.0.1 / [::1] URLs (default true). */
  normalizePorts?: boolean;
  /** Normalize UUIDs and ULIDs (default true). */
  normalizeUUIDs?: boolean;
  /** Normalize JWTs, CSRF tokens, nonces, and long hex/base64url tokens (default true). */
  normalizeTokens?: boolean;
  /** Normalize ISO timestamps, YYYY-MM-DD / YYYY/MM/DD / Japanese dates, and HH:MM(:SS) times (default true). */
  normalizeDates?: boolean;
  /** Normalize purely numeric URL path segments to `<id>` (default true). */
  normalizeNumericPathSegments?: boolean;
  /** Strip common tracking query parameters (utm_*, fbclid, gclid, mc_cid, mc_eid) (default true). */
  stripTrackingParams?: boolean;
  /** Trim and collapse internal whitespace runs to a single space in normalized text (default true). */
  normalizeWhitespace?: boolean;
  /** Caller-supplied additional normalizers applied after built-ins. */
  extraNormalizers?: CacheNormalizer[];
}

const VOLATILE_QUERY_PARAMS = new Set([
  'csrf', 'csrf_token', '_csrf', 'xsrf', 'nonce', 'token', 'state', 't', 'ts', '_', 'timestamp', 'cb', 'cachebust', 'v',
  'api_key', 'apikey', 'access_token', 'auth_token', 'client_secret', 'password', 'passwd', 'secret', 'session_id', 'sig', 'signature', 'x-api-key',
]);

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid', 'gclid', 'mc_cid', 'mc_eid',
]);

function isTrackingQueryParam(lowerKey: string): boolean {
  return lowerKey.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lowerKey);
}

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ULID_RE = /\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/g;
const LONG_HEX_RE = /\b[0-9a-f]{24,}\b/gi;
const NAMED_TOKEN_RE = /(\b(?:csrf|xsrf|nonce|token|authenticity_token|session_id|request_id)\s*[:=]\s*["']?)([A-Za-z0-9._~+/-]{12,})(["']?)/gi;
const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const DATE_RE = /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/g;
const JP_DATE_RE = /\d{4}年\d{1,2}月\d{1,2}日/g;
const TIME_RE = /\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g;
const LOCALHOST_PORT_RE = /(https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])):\d+/gi;
const NUMERIC_PATH_SEGMENT_RE = /\/\d+(?=\/|$)/g;
const ENCODED_PLACEHOLDER_RE = /%3C(id|uuid|ulid|jwt|token|timestamp|date)%3E/gi;

export function normalizeURLForCache(rawURL: string, options: CacheNormalizeOptions = {}): string {
  const {
    normalizePorts = true,
    normalizeUUIDs = true,
    normalizeTokens = true,
    normalizeDates = true,
    normalizeNumericPathSegments = true,
    stripTrackingParams = true,
    extraNormalizers,
  } = options;
  try {
    const parsed = new URL(rawURL);
    parsed.username = '';
    parsed.password = '';
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(parsed.hostname);
    const hostPart = isLocal && normalizePorts && parsed.port ? `${parsed.hostname}:<port>` : parsed.host;
    let pathname = parsed.pathname.replace(ENCODED_PLACEHOLDER_RE, (_, tag: string) => `<${tag.toLowerCase()}>`);
    if (normalizeUUIDs) pathname = pathname.replace(UUID_RE, '<uuid>').replace(ULID_RE, '<ulid>');
    if (normalizeTokens) pathname = pathname.replace(JWT_RE, '<jwt>').replace(LONG_HEX_RE, '<token>');
    if (normalizeDates) pathname = pathname.replace(ISO_TS_RE, '<timestamp>').replace(DATE_RE, '<date>');
    if (normalizeNumericPathSegments) pathname = pathname.replace(NUMERIC_PATH_SEGMENT_RE, '/<id>');
    const keptParams: string[] = [];
    for (const [key, val] of [...parsed.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const lowerKey = key.toLowerCase();
      if (VOLATILE_QUERY_PARAMS.has(lowerKey)) continue;
      if (stripTrackingParams && isTrackingQueryParam(lowerKey)) continue;
      keptParams.push(`${key}=${redactString(normalizeTextForCache(val, options))}`);
    }
    let out = `${parsed.protocol}//${hostPart}${redactString(pathname)}${keptParams.length ? `?${keptParams.join('&')}` : ''}`;
    if (extraNormalizers) for (const { pattern, replacement } of extraNormalizers) out = out.replace(pattern, replacement);
    return out;
  } catch {
    return redactString(normalizeTextForCache(rawURL, options));
  }
}

export function normalizeTextForCache(text: string, options: CacheNormalizeOptions = {}): string {
  const {
    normalizePorts = true,
    normalizeUUIDs = true,
    normalizeTokens = true,
    normalizeDates = true,
    normalizeWhitespace = true,
    extraNormalizers,
  } = options;
  let out = text;
  if (normalizeWhitespace) out = out.trim().replace(/\s+/g, ' ');
  if (normalizePorts) out = out.replace(LOCALHOST_PORT_RE, '$1:<port>');
  if (normalizeTokens) {
    out = out.replace(JWT_RE, '<jwt>');
    out = out.replace(NAMED_TOKEN_RE, '$1<token>$3');
  }
  if (normalizeUUIDs) {
    out = out.replace(UUID_RE, '<uuid>');
    out = out.replace(ULID_RE, '<ulid>');
  }
  if (normalizeTokens) out = out.replace(LONG_HEX_RE, '<token>');
  if (normalizeDates) {
    out = out.replace(ISO_TS_RE, '<timestamp>');
    out = out.replace(DATE_RE, '<date>');
    out = out.replace(JP_DATE_RE, '<date>');
    out = out.replace(TIME_RE, '<time>');
  }
  if (extraNormalizers) {
    for (const { pattern, replacement } of extraNormalizers) out = out.replace(pattern, replacement);
  }
  return out;
}

export function normalizeValueForCache(value: unknown, options: CacheNormalizeOptions = {}, keyName?: string): unknown {
  if (typeof value === 'string') {
    if (keyName === 'url' || keyName === 'href' || /^https?:\/\//i.test(value)) {
      return normalizeURLForCache(value, options);
    }
    return normalizeTextForCache(value, options);
  }
  if (Array.isArray(value)) return value.map(item => normalizeValueForCache(item, options));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, normalizeValueForCache(v, options, k)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export function normalizedCacheKey(value: unknown, options: CacheNormalizeOptions = {}): string {
  const normalized = normalizeValueForCache(value, options);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export interface DecisionCacheStore {
  get(key: string): Promise<DecisionResult | undefined> | DecisionResult | undefined;
  set(key: string, result: DecisionResult): Promise<void> | void;
}

export class MemoryDecisionCache implements DecisionCacheStore {
  private readonly map = new Map<string, DecisionResult>();
  get(key: string): DecisionResult | undefined { return this.map.get(key); }
  set(key: string, result: DecisionResult): void { this.map.set(key, structuredClone(result)); }
  get size(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
}

function cachedResultFits(result: DecisionResult, request: DecisionRequest): boolean {
  for (const [id, question] of Object.entries(request.questions)) {
    const answer = result.answers?.[id];
    if (!answer || !Object.hasOwn(question.criteria, answer.choice)) return false;
    if (!Number.isFinite(answer.confidence) || answer.confidence < 0 || answer.confidence > 1) return false;
  }
  return true;
}

function isSemanticVerificationRequest(request: DecisionRequest): boolean {
  return Object.keys(request.questions).some(key => key.startsWith('compare_') || key.startsWith('source_'));
}

/**
 * Wraps any DecisionEngine with normalized-key caching so volatile ports, UUIDs,
 * CSRF tokens, and dates do not cause cache misses across runs.
 */
export class CachedDecisionEngine implements DecisionEngine {
  readonly stats = { hits: 0, misses: 0 };
  private readonly store: DecisionCacheStore;
  private readonly normalizeOptions: CacheNormalizeOptions;

  constructor(
    private readonly inner: DecisionEngine,
    options: { store?: DecisionCacheStore; normalize?: CacheNormalizeOptions } = {},
  ) {
    this.store = options.store ?? new MemoryDecisionCache();
    this.normalizeOptions = options.normalize ?? {};
  }

  async decide(request: DecisionRequest, options?: { signal?: AbortSignal; maxRetries?: number }): Promise<DecisionResult> {
    options?.signal?.throwIfAborted();
    if (isSemanticVerificationRequest(request)) {
      return this.inner.decide(request, options);
    }
    const key = normalizedCacheKey(wireDecisionRequest(request), this.normalizeOptions);
    const cached = await this.store.get(key);
    if (cached && cachedResultFits(cached, request)) {
      this.stats.hits++;
      return {
        ...structuredClone(cached),
        usage: { input_tokens: 0, output_tokens: 0 },
        elapsedMs: 0,
      };
    }
    this.stats.misses++;
    const fresh = await this.inner.decide(request, options);
    await this.store.set(key, fresh);
    return fresh;
  }
}
