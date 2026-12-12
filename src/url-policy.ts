import { BrowserError } from './errors.js';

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
  if (url.protocol === 'https:' || url.protocol === 'wss:') return '443';
  if (url.protocol === 'http:' || url.protocol === 'ws:') return '80';
  return '';
}

function effectiveScheme(protocol: string): 'http:' | 'https:' | undefined {
  if (protocol === 'http:' || protocol === 'ws:') return 'http:';
  if (protocol === 'https:' || protocol === 'wss:') return 'https:';
  return undefined;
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

function parseHttpOrWsUrl(rawUrl: string): URL | undefined {
  const parsed = URL.parse(rawUrl.trim());
  if (!parsed || !effectiveScheme(parsed.protocol)) return undefined;
  return parsed;
}

function matchesRule(parsed: URL, rule: AllowedOriginRule): boolean {
  if (rule.scheme && effectiveScheme(parsed.protocol) !== rule.scheme) return false;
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
 * Checks whether an HTTP(S) or WebSocket (ws/wss) URL matches at least one allowlist entry.
 * Explicit scheme and port constraints are preserved (`ws:` maps to `http:`/80, `wss:` maps to `https:`/443);
 * bare hosts match any supported scheme and port.
 */
export function matchesAllowedDomain(url: string, allowedDomains: readonly string[]): boolean {
  const parsed = parseHttpOrWsUrl(url);
  if (!parsed) return false;
  return matchesParsedUrl(parsed, allowedDomains);
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return undefined;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as [
    number,
    number,
    number,
    number,
  ];
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return octets;
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Alibaba IMDS
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function parseIpv6Groups(raw: string): number[] | undefined {
  const stripped = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  const zoneIdx = stripped.indexOf('%');
  const addr = zoneIdx >= 0 ? stripped.slice(0, zoneIdx) : stripped;
  if (!addr.includes(':')) return undefined;

  const halves = addr.split('::');
  if (halves.length > 2) return undefined;

  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (i === tokens.length - 1 && token.includes('.')) {
        const ipv4 = parseIpv4Octets(token);
        if (!ipv4) return undefined;
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return undefined;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0]!);
  if (!left) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;

  const right = parsePart(halves[1]!);
  if (!right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** Strict loopback check used for local model endpoints (localhost, [::1], 127.0.0.0/8). */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
  if (normalized === 'localhost' || normalized === '[::1]') return true;
  const ipv4 = parseIpv4Octets(normalized);
  return ipv4 !== undefined && ipv4[0] === 127;
}

/**
 * Returns true for loopback, RFC1918 private, CGNAT, link-local, IPv6 ULA,
 * IPv4-mapped/compatible private IPv6, multicast/reserved, and cloud metadata hostnames.
 */
export function isPrivateOrMetadataHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!normalized) return true;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (METADATA_HOSTS.has(normalized)) return true;

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) return isPrivateIpv4(ipv4);

  if (normalized.includes(':')) {
    const groups = parseIpv6Groups(normalized);
    if (!groups) return true; // Fail closed on malformed IPv6 literal.
    const g0 = groups[0]!;
    const g5 = groups[5]!;
    const g6 = groups[6]!;
    const g7 = groups[7]!;
    const firstFiveZero = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
    if (firstFiveZero && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true; // :: or ::1
    if (firstFiveZero && (g5 === 0xffff || g5 === 0)) {
      return isPrivateIpv4([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
    }
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes AWS IPv6 IMDS fd00:ec2::254)
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  }

  return false;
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

  const parsed = options.isNavigation ? parseHttpUrl(trimmed) : parseHttpOrWsUrl(trimmed);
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
 * Expands a URL into its raw, canonicalized, and bounded fixed-point percent-decoded forms (up to maxPasses).
 * Reports `exceededDecodeLimit: true` when decoding still mutates after the pass cap so callers can fail closed.
 */
export function expandUrlVariants(url: string, maxPasses = MAX_PERCENT_DECODE_PASSES): UrlVariantsResult {
  const trimmed = url.trim();
  const variants = new Set<string>([url]);
  if (trimmed !== url) variants.add(trimmed);
  variants.add(canonicalizeUrlPath(trimmed));

  let current = trimmed;
  for (let pass = 0; pass < maxPasses; pass++) {
    const decoded = decodePercentOnce(current);
    if (decoded === current) {
      return { variants: [...variants], exceededDecodeLimit: false };
    }
    variants.add(decoded);
    variants.add(canonicalizeUrlPath(decoded));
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
