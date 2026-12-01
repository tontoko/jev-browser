import { statSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { BrowserError } from './errors.js';
export function matchesAllowedDomain(url: string, allowedDomains: readonly string[]): boolean {
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  for (const raw of allowedDomains) {
    const pattern = raw.trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0]?.split(":")[0] ?? "";
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (host === suffix || host.endsWith("." + suffix)) return true;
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

const safetyPolicySchema = z.object({
  allowedOrigins: z.array(z.string().min(1)).optional(),
  blockedUrlPatterns: z.array(z.string().min(1)).optional(),
  blockedRequests: z.array(z.object({
    method: z.string().min(1).optional(),
    urlPattern: z.string().min(1),
    reason: z.string().optional(),
  }).strict()).optional(),
}).strict();

/** Loads and validates a JSON safety policy file. */
export function loadSafetyPolicyFile(path: string): SafetyPolicy {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch { throw new BrowserError('INVALID_ARGUMENT', `Safety policy file could not be read: ${path}`); }
  let json: unknown;
  try { json = JSON.parse(raw); }
  catch { throw new BrowserError('INVALID_ARGUMENT', `Safety policy file must be valid JSON: ${path}`); }
  const parsed = safetyPolicySchema.safeParse(json);
  if (!parsed.success) {
    throw new BrowserError('INVALID_ARGUMENT', `Invalid safety policy: ${parsed.error.issues.map(i => i.message).join('; ')}`);
  }
  return parsed.data;
}

/** Checks whether a saved Playwright storageState file exists and is within the configured TTL. */
export function checkStorageStateFreshness(path: string, ttlMs: number): StorageStateFreshness {
  try {
    const st = statSync(path);
    const ageMs = Math.max(0, Date.now() - st.mtimeMs);
    return { path, exists: true, fresh: ageMs <= ttlMs, ageMs: Math.round(ageMs), ttlMs };
  } catch {
    return { path, exists: false, fresh: false, ttlMs };
  }
}

/** Converts a simple glob pattern (* and **) into a case-insensitive RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___DOUBLE_STAR___/g, '.*');
  return new RegExp(escaped, 'i');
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
    if ((url.startsWith('http://') || url.startsWith('https://')) && !matchesAllowedDomain(url, policy.allowedOrigins)) {
      return `Navigation to ${url} is outside allowedOrigins.`;
    }
  }

  if (policy.blockedUrlPatterns?.length) {
    for (const pattern of policy.blockedUrlPatterns) {
      if (globToRegExp(pattern).test(url)) {
        return `URL matched blockedUrlPatterns (${pattern}).`;
      }
    }
  }

  if (policy.blockedRequests?.length) {
    for (const rule of policy.blockedRequests) {
      if (rule.method && rule.method.toUpperCase() !== method) continue;
      if (globToRegExp(rule.urlPattern).test(url)) {
        return rule.reason ?? `${method} request matched blockedRequests (${rule.urlPattern}).`;
      }
    }
  }

  return undefined;
}
