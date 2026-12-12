import { BrowserError } from './errors.js';
import { classifyIpLiteral, isLoopbackIp } from './ip-classifier.js';

export interface AllowedOriginRule {
  scheme?: 'http:' | 'https:';
  host: string;
  wildcard: boolean;
  port?: string;
}

export interface OriginPolicyOptions {
  isNavigation: boolean;
  enforceSubresourceOrigins?: boolean;
  label: 'allowedDomains' | 'allowedOrigins';
}

export interface EndpointURLOptions {
  label?: string;
  allowPlaintextHttp?: boolean;
  insecureMessage?: string;
}

export interface UrlVariantsResult {
  variants: string[];
  exceededDecodeLimit: boolean;
}

export const MAX_PERCENT_DECODE_PASSES = 8;

const METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'metadata.azure.internal',
]);

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  if (url.protocol === 'https:') return '443';
  if (url.protocol === 'http:') return '80';
  return '';
}

function parseValidPort(rawPort: string): string | undefined {
  if (!/^\d{1,5}$/.test(rawPort)) return undefined;
  const num = Number(rawPort);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return undefined;
  return String(num);
}

/** Parses a single allowlist entry into a structured scheme, host, wildcard, and port rule with IPv6 support. */
export function parseAllowedOriginRule(raw: string): AllowedOriginRule | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let scheme: 'http:' | 'https:' | undefined;
  let rest = trimmed;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (schemeMatch) {
    const proto = `${schemeMatch[1]!.toLowerCase()}:`;
    if (proto !== 'http:' && proto !== 'https:') return undefined;
    scheme = proto;
    rest = rest.slice(schemeMatch[0].length);
  }

  // Strip any path, query, or fragment from the authority portion.
  const sepIndex = rest.search(/[/?#\\]/);
  if (sepIndex >= 0) rest = rest.slice(0, sepIndex);
  if (!rest || rest.includes('@')) return undefined;

  let wildcard = false;
  if (rest.startsWith('*.')) {
    wildcard = true;
    rest = rest.slice(2);
    if (!rest || rest.startsWith('[') || rest.includes('*')) return undefined;
  } else if (rest.includes('*')) {
    return undefined;
  }

  let explicitPort: string | undefined;
  let authority = rest;

  if (rest.startsWith('[')) {
    const closeBracket = rest.indexOf(']');
    if (closeBracket < 2) return undefined;
    const after = rest.slice(closeBracket + 1);
    if (after.length > 0) {
      if (!after.startsWith(':')) return undefined;
      explicitPort = parseValidPort(after.slice(1));
      if (!explicitPort) return undefined;
    }
  } else {
    const firstColon = rest.indexOf(':');
    const lastColon = rest.lastIndexOf(':');
    if (firstColon !== -1 && firstColon !== lastColon) {
      // Unbracketed IPv6 literal (e.g. ::1).
      authority = `[${rest}]`;
    } else if (firstColon !== -1) {
      explicitPort = parseValidPort(rest.slice(firstColon + 1));
      if (!explicitPort) return undefined;
      authority = rest.slice(0, firstColon);
      if (!authority) return undefined;
    }
  }

  const probeScheme = scheme ?? 'http:';
  const probeAuthority =
    authority.startsWith('[') || !explicitPort ? authority : `${authority}:${explicitPort}`;
  const parsed = URL.parse(`${probeScheme}//${probeAuthority}`);
  if (!parsed || !parsed.hostname || parsed.username || parsed.password) return undefined;

  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes('*')) return undefined;

  const port = explicitPort ?? (scheme ? (scheme === 'https:' ? '443' : '80') : undefined);
  return {
    ...(scheme ? { scheme } : {}),
    host,
    wildcard,
    ...(port ? { port } : {}),
  };
}

function parseHttpUrl(rawUrl: string): URL | undefined {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return undefined;
  return parsed;
}

function matchesRule(parsed: URL, rule: AllowedOriginRule): boolean {
  if (rule.scheme && parsed.protocol !== rule.scheme) return false;
  if (rule.port && effectivePort(parsed) !== rule.port) return false;
  const host = parsed.hostname.toLowerCase();
  if (rule.wildcard) {
    return host === rule.host || host.endsWith(`.${rule.host}`);
  }
  return host === rule.host;
}

function matchesParsedUrl(parsed: URL, allowedDomains: readonly string[]): boolean {
  for (const raw of allowedDomains) {
    const rule = parseAllowedOriginRule(raw);
    if (rule && matchesRule(parsed, rule)) return true;
  }
  return false;
}

/**
 * Checks whether an HTTP(S) URL matches at least one allowlist entry.
 * Explicit scheme and port constraints are preserved; bare hosts match either HTTP(S) scheme and any port.
 */
export function matchesAllowedDomain(url: string, allowedDomains: readonly string[]): boolean {
  const parsed = parseHttpUrl(url);
  if (!parsed) return false;
  return matchesParsedUrl(parsed, allowedDomains);
}

/** Strict loopback check used for local model endpoints (localhost, [::1], 127.0.0.0/8). */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
  if (normalized === 'localhost') return true;
  return isLoopbackIp(normalized);
}

/**
 * Returns true for loopback, RFC1918 private, CGNAT, link-local, RFC 2544 benchmarking,
 * IPv6 ULA/site-local/discard/NAT64/SIIT/6to4/Teredo private ranges, multicast/reserved,
 * malformed IP literals, and cloud metadata hostnames.
 */
export function isPrivateOrMetadataHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (METADATA_HOSTS.has(normalized)) return true;

  const classification = classifyIpLiteral(normalized);
  return classification === 'special' || classification === 'invalid';
}

/**
 * Unified fail-closed origin evaluator for navigations, redirects, and subresource requests.
 * Trims input, parses with URL.parse, allows only http: and https: (plus about:blank for navigations),
 * and denies all other schemes or unparseable URLs.
 */
export function evaluateOriginPolicy(
  url: string,
  allowed: readonly string[],
  options: OriginPolicyOptions,
): string | undefined {
  if (!allowed.length) return undefined;
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();

  if (options.isNavigation && lower === 'about:blank') return undefined;

  const parsed = parseHttpUrl(trimmed);
  if (!parsed) {
    if (options.isNavigation) {
      return options.label === 'allowedDomains'
        ? `Navigation to ${trimmed || url} is blocked by allowedDomains.`
        : `Navigation to ${url} is outside allowedOrigins.`;
    }
    return `Subresource request to ${trimmed || url} is blocked by ${options.label}.`;
  }

  if (options.isNavigation) {
    if (!matchesParsedUrl(parsed, allowed)) {
      return options.label === 'allowedDomains'
        ? `Navigation to ${parsed.hostname} is blocked by allowedDomains.`
        : `Navigation to ${url} is outside allowedOrigins.`;
    }
    return undefined;
  }

  if (options.enforceSubresourceOrigins) {
    if (!matchesParsedUrl(parsed, allowed)) {
      return `Subresource request to ${parsed.hostname} is blocked by ${options.label}.`;
    }
    return undefined;
  }

  if (isPrivateOrMetadataHost(parsed.hostname) && !matchesParsedUrl(parsed, allowed)) {
    return `Subresource request to private or metadata host ${parsed.hostname} is blocked by ${options.label}.`;
  }

  return undefined;
}

/** Normalizes backslashes, repeated slashes, and dot segments in a URL path while preserving query and fragment. */
export function canonicalizeUrlPath(input: string): string {
  const authorityMatch = /^([a-z][a-z0-9+.-]*:\/\/[^/?#\\]*)(.*)$/i.exec(input);
  const prefix = authorityMatch ? authorityMatch[1]! : '';
  const rest = authorityMatch ? authorityMatch[2]! : input;
  const suffixIdx = rest.search(/[?#]/);
  const rawPath = suffixIdx >= 0 ? rest.slice(0, suffixIdx) : rest;
  const suffix = suffixIdx >= 0 ? rest.slice(suffixIdx) : '';

  const slashed = rawPath.replace(/\\/g, '/');
  if (!slashed) return `${prefix}${suffix}`;

  const hasLeadingSlash = slashed.startsWith('/') || prefix.length > 0;
  const hasTrailingSlash = slashed.endsWith('/') || slashed.endsWith('/.') || slashed.endsWith('/..');
  const stack: string[] = [];
  for (const segment of slashed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(segment);
    }
  }

  const joined = stack.join('/');
  const normalizedPath = `${hasLeadingSlash ? '/' : ''}${joined}${hasTrailingSlash && joined.length > 0 ? '/' : ''}`;
  return `${prefix}${normalizedPath}${suffix}`;
}

function decodePercentOnce(value: string): string {
  return value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/**
 * Normalizes a URL's authority via WHATWG URL.parse(): lowercases scheme and hostname,
 * removes default ports (:80, :443), strips username/password, and strips trailing hostname dots.
 */
export function normalizeUrlAuthority(input: string): string | undefined {
  const parsed = URL.parse(input);
  if (!parsed) return undefined;
  parsed.username = '';
  parsed.password = '';
  if (parsed.hostname) {
    const strippedHost = parsed.hostname.replace(/\.+$/, '');
    if (strippedHost && strippedHost !== parsed.hostname) {
      parsed.hostname = strippedHost;
    }
  }
  return parsed.href;
}

function addExpandedVariants(variants: Set<string>, candidate: string): void {
  variants.add(candidate);
  const canonical = canonicalizeUrlPath(candidate);
  variants.add(canonical);
  const normalized = normalizeUrlAuthority(candidate);
  if (normalized) {
    variants.add(normalized);
    variants.add(canonicalizeUrlPath(normalized));
  }
  if (canonical !== candidate) {
    const normalizedCanonical = normalizeUrlAuthority(canonical);
    if (normalizedCanonical) {
      variants.add(normalizedCanonical);
      variants.add(canonicalizeUrlPath(normalizedCanonical));
    }
  }
}

/**
 * Expands a URL into its raw, authority-normalized, path-canonicalized, and bounded fixed-point
 * percent-decoded forms (up to maxPasses). Reports `exceededDecodeLimit: true` when decoding still
 * mutates after the pass cap so callers can fail closed.
 */
export function expandUrlVariants(url: string, maxPasses = MAX_PERCENT_DECODE_PASSES): UrlVariantsResult {
  const trimmed = url.trim();
  const variants = new Set<string>([url]);
  addExpandedVariants(variants, trimmed);

  let current = trimmed;
  for (let pass = 0; pass < maxPasses; pass++) {
    const decoded = decodePercentOnce(current);
    if (decoded === current) {
      return { variants: [...variants], exceededDecodeLimit: false };
    }
    addExpandedVariants(variants, decoded);
    current = decoded;
  }

  const stillMutates = decodePercentOnce(current) !== current;
  return { variants: [...variants], exceededDecodeLimit: stillMutates };
}

/**
 * Validates an outbound model/judge endpoint URL: requires HTTP(S), rejects embedded credentials,
 * query strings, and fragments, and enforces HTTPS or loopback HTTP unless allowPlaintextHttp is set.
 */
export function validateEndpointURL(rawUrl: string | undefined, options: EndpointURLOptions = {}): URL {
  const label = options.label ?? 'endpoint';
  const url = parseHttpUrl(rawUrl ?? '');
  if (!url) {
    throw new BrowserError('CONFIG', `The ${label} baseURL must be an HTTP(S) URL.`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new BrowserError('CONFIG', `The ${label} baseURL must not contain credentials, a query or a fragment.`);
  }
  if (!options.allowPlaintextHttp && url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new BrowserError(
      'CONFIG',
      options.insecureMessage ?? `The ${label} baseURL must use HTTPS, or HTTP to a loopback host.`,
    );
  }
  return url;
}

/** Wraps a fetch implementation so every outbound request enforces `redirect: 'error'`. */
export function createNoRedirectFetch(inner: typeof globalThis.fetch = globalThis.fetch): typeof globalThis.fetch {
  return (input, init) => inner(input, { ...init, redirect: 'error' });
}
