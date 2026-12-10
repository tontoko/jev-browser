import { evaluateOriginPolicy, expandUrlVariants, matchesAllowedDomain } from './url-policy.js';

export { matchesAllowedDomain };

export interface BlockedRequestRule {
  method?: string;
  urlPattern: string;
  reason?: string;
}

export interface SafetyPolicy {
  /** Hostnames, origin URLs, or *.domain.tld patterns allowed for navigation (and subresources when enforceSubresourceOrigins is true). */
  allowedOrigins?: readonly string[];
  /** When true, confines all subresource requests to allowedOrigins/allowedDomains instead of only blocking private/local/metadata hosts. */
  enforceSubresourceOrigins?: boolean;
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

/** The first pattern that matches any canonicalized or percent-decoded URL variant, or undefined. */
function blockedPattern(patterns: readonly string[], variants: readonly string[]): string | undefined {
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

  if (policy.allowedOrigins?.length) {
    const originReason = evaluateOriginPolicy(url, policy.allowedOrigins, {
      isNavigation: request.isNavigation === true,
      enforceSubresourceOrigins: policy.enforceSubresourceOrigins === true,
      label: 'allowedOrigins',
    });
    if (originReason) return originReason;
  }

  const hasPatternRules = Boolean(policy.blockedUrlPatterns?.length || policy.blockedRequests?.length);
  const expanded = hasPatternRules ? expandUrlVariants(url) : undefined;
  if (expanded?.exceededDecodeLimit) {
    return 'URL exceeded percent-decoding depth limit.';
  }

  if (policy.blockedUrlPatterns?.length && expanded) {
    const pattern = blockedPattern(policy.blockedUrlPatterns, expanded.variants);
    if (pattern) return `URL matched blockedUrlPatterns (${pattern}).`;
  }

  if (policy.blockedRequests?.length && expanded) {
    for (const rule of policy.blockedRequests) {
      if (rule.method && rule.method.toUpperCase() !== method) continue;
      if (blockedPattern([rule.urlPattern], expanded.variants)) {
        return rule.reason ?? `${method} request matched blockedRequests (${rule.urlPattern}).`;
      }
    }
  }

  return undefined;
}
