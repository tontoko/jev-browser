export function matchesAllowedDomain(url: string, allowedDomains: readonly string[]): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  for (const raw of allowedDomains) {
    const pattern = raw.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0]?.split(':')[0] ?? '';
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (host === suffix || host.endsWith('.' + suffix)) return true;
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

export interface BlockedRequestRule {
  method?: string;
  urlPattern: string;
  reason?: string;
}

export interface SafetyPolicy {
  /** Hostnames or *.domain.tld patterns allowed for navigation. */
  allowedOrigins?: readonly string[];
  /** Glob-like URL patterns (e.g. "*checkout*", "*stripe.com*", "*\/delete*") blocked for navigation and requests. */
  blockedUrlPatterns?: readonly string[];
  /** Method + URL rules blocked before hitting the network (e.g. destructive DELETE or POST /account/delete). */
  blockedRequests?: readonly BlockedRequestRule[];
}

export interface BlockedPolicyEvent {
  timestamp: string;
  method: string;
  url: string;
  reason: string;
}

export interface StorageStateFreshness {
  path: string;
  exists: boolean;
  fresh: boolean;
  ageMs?: number;
  ttlMs: number;
}

/**
 * Converts a simple glob pattern (* and **) into a case-insensitive RegExp.
 * Only `*` and `**` are wildcards; every other regex metacharacter is literal, including `?`,
 * which in a URL rule is always the query separator and must never act as a quantifier.
 */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___DOUBLE_STAR___/g, '.*');
  return new RegExp(escaped, 'i');
}

/** A URL plus its percent-decoded forms (double encoding included), so `/%64elete` cannot slip past a `*delete*` rule. */
function urlVariants(url: string): string[] {
  const variants = [url];
  let current = url;
  // Byte-wise: never throws on a malformed escape, which would otherwise disable the check for that URL.
  for (let round = 0; round < 2; round++) {
    const decoded = current.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (decoded === current) break;
    variants.push(decoded);
    current = decoded;
  }
  return variants;
}

/** The first pattern that matches the URL or any of its decoded forms, or undefined. */
function blockedPattern(patterns: readonly string[], url: string): string | undefined {
  const variants = urlVariants(url);
  for (const pattern of patterns) {
    const re = globToRegExp(pattern);
    if (variants.some(variant => re.test(variant))) return pattern;
  }
  return undefined;
}

/**
 * Evaluates a navigation or HTTP request against a SafetyPolicy.
 * Returns a human-readable block reason when denied, or undefined when allowed.
 */
export function evaluateSafetyPolicy(
  policy: SafetyPolicy,
  request: { url: string; method?: string; isNavigation?: boolean },
): string | undefined {
  const method = (request.method ?? 'GET').toUpperCase();
  const url = request.url;

  if (request.isNavigation && policy.allowedOrigins?.length) {
    const trimmed = url.trim();
    const lower = trimmed.toLowerCase();
    if (lower !== 'about:blank') {
      if (!(lower.startsWith('http://') || lower.startsWith('https://')) || !matchesAllowedDomain(trimmed, policy.allowedOrigins)) {
        return `Navigation to ${url} is outside allowedOrigins.`;
      }
    }
  }

  if (policy.blockedUrlPatterns?.length) {
    const pattern = blockedPattern(policy.blockedUrlPatterns, url);
    if (pattern) return `URL matched blockedUrlPatterns (${pattern}).`;
  }

  if (policy.blockedRequests?.length) {
    for (const rule of policy.blockedRequests) {
      if (rule.method && rule.method.toUpperCase() !== method) continue;
      if (blockedPattern([rule.urlPattern], url)) {
        return rule.reason ?? `${method} request matched blockedRequests (${rule.urlPattern}).`;
      }
    }
  }

  return undefined;
}
