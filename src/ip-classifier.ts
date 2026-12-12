export type IpClassification = 'public' | 'special' | 'invalid' | 'not-ip';

interface Ipv4Cidr {
  readonly base: number;
  readonly mask: number;
  readonly label: string;
}

interface Ipv6Cidr {
  readonly base: bigint;
  readonly shift: bigint;
  readonly label: string;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const IPV4_MASK_32 = 0xffffffffn;

/** Parses a strict dotted-decimal IPv4 literal into an unsigned 32-bit integer. */
export function parseIpv4(host: string): number | undefined {
  const match = IPV4_RE.exec(host);
  if (!match) return undefined;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return undefined;
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function parseIpv6Part(part: string, allowTrailingIpv4: boolean): number[] | undefined {
  if (!part) return [];
  const tokens = part.split(':');
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (allowTrailingIpv4 && i === tokens.length - 1 && token.includes('.')) {
      const ipv4 = parseIpv4(token);
      if (ipv4 === undefined) return undefined;
      out.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
    } else {
      if (!HEX_GROUP_RE.test(token)) return undefined;
      out.push(Number.parseInt(token, 16));
    }
  }
  return out;
}

/** Parses a bracketed or unbracketed IPv6 literal (with optional zone ID) into a 128-bit unsigned BigInt. */
export function parseIpv6(raw: string): bigint | undefined {
  const hasOpen = raw.startsWith('[');
  const hasClose = raw.endsWith(']');
  if (hasOpen !== hasClose) return undefined;
  const stripped = hasOpen ? raw.slice(1, -1) : raw;
  const zoneIdx = stripped.indexOf('%');
  const addr = zoneIdx >= 0 ? stripped.slice(0, zoneIdx) : stripped;
  if (!addr.includes(':')) return undefined;

  const halves = addr.split('::');
  if (halves.length > 2) return undefined;

  const left = parseIpv6Part(halves[0]!, halves.length === 1);
  if (!left) return undefined;

  let groups: number[];
  if (halves.length === 1) {
    if (left.length !== 8) return undefined;
    groups = left;
  } else {
    const right = parseIpv6Part(halves[1]!, true);
    if (!right) return undefined;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return undefined;
    groups = [...left, ...Array<number>(missing).fill(0), ...right];
  }

  let value = 0n;
  for (const group of groups) {
    value = (value << 16n) | BigInt(group);
  }
  return value;
}

function compileIpv4Cidr(cidr: string, label: string): Ipv4Cidr {
  const [rawIp, rawPrefix] = cidr.split('/');
  const base = parseIpv4(rawIp ?? '');
  const prefix = Number(rawPrefix);
  if (base === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`Invalid IPv4 CIDR: ${cidr}`);
  }
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return { base: (base & mask) >>> 0, mask, label };
}

function compileIpv6Cidr(cidr: string, label: string): Ipv6Cidr {
  const [rawIp, rawPrefix] = cidr.split('/');
  const base = parseIpv6(rawIp ?? '');
  const prefix = Number(rawPrefix);
  if (base === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
    throw new Error(`Invalid IPv6 CIDR: ${cidr}`);
  }
  const shift = BigInt(128 - prefix);
  return { base: base >> shift, shift, label };
}

function matchesIpv4Cidr(addr: number, cidr: Ipv4Cidr): boolean {
  return ((addr & cidr.mask) >>> 0) === cidr.base;
}

function matchesIpv6Cidr(addr: bigint, cidr: Ipv6Cidr): boolean {
  return (addr >> cidr.shift) === cidr.base;
}

const SPECIAL_IPV4_CIDRS: readonly Ipv4Cidr[] = [
  compileIpv4Cidr('0.0.0.0/8', 'unspecified'),
  compileIpv4Cidr('10.0.0.0/8', 'RFC 1918 private'),
  compileIpv4Cidr('100.64.0.0/10', 'RFC 6598 CGNAT'),
  compileIpv4Cidr('127.0.0.0/8', 'loopback'),
  compileIpv4Cidr('169.254.0.0/16', 'link-local / IMDS'),
  compileIpv4Cidr('172.16.0.0/12', 'RFC 1918 private'),
  compileIpv4Cidr('192.0.0.0/24', 'IETF protocol assignments'),
  compileIpv4Cidr('192.168.0.0/16', 'RFC 1918 private'),
  compileIpv4Cidr('198.18.0.0/15', 'RFC 2544 benchmarking'),
  compileIpv4Cidr('224.0.0.0/4', 'multicast'),
  compileIpv4Cidr('240.0.0.0/4', 'reserved / broadcast'),
];

const SPECIAL_IPV6_CIDRS: readonly Ipv6Cidr[] = [
  compileIpv6Cidr('::/128', 'unspecified'),
  compileIpv6Cidr('::1/128', 'loopback'),
  compileIpv6Cidr('100::/64', 'RFC 6666 discard'),
  compileIpv6Cidr('64:ff9b:1::/48', 'RFC 8215 NAT64 local-use'),
  compileIpv6Cidr('fc00::/7', 'RFC 4193 ULA'),
  compileIpv6Cidr('fe80::/10', 'link-local'),
  compileIpv6Cidr('fec0::/10', 'RFC 3879 site-local'),
  compileIpv6Cidr('ff00::/8', 'multicast'),
];

const IPV4_LOOPBACK_CIDR = compileIpv4Cidr('127.0.0.0/8', 'loopback');
const IPV4_MAPPED_PREFIX = compileIpv6Cidr('::ffff:0:0/96', 'IPv4-mapped');
const IPV4_COMPATIBLE_PREFIX = compileIpv6Cidr('::/96', 'IPv4-compatible');
const SIIT_PREFIX = compileIpv6Cidr('::ffff:0:0:0/96', 'RFC 2765 SIIT');
const NAT64_WELL_KNOWN_PREFIX = compileIpv6Cidr('64:ff9b::/96', 'RFC 6052 NAT64');
const SIX_TO_FOUR_PREFIX = compileIpv6Cidr('2002::/16', 'RFC 3056 6to4');
const TEREDO_PREFIX = compileIpv6Cidr('2001::/32', 'RFC 4380 Teredo');

/** Returns true when a 32-bit IPv4 address falls inside any IANA special-purpose CIDR. */
export function isSpecialIpv4(addr: number): boolean {
  const unsigned = addr >>> 0;
  return SPECIAL_IPV4_CIDRS.some(cidr => matchesIpv4Cidr(unsigned, cidr));
}

/**
 * Returns true when a 128-bit IPv6 address matches an IANA special-purpose CIDR or
 * unpacks to a non-public embedded IPv4 address under IPv4-mapped, IPv4-compatible,
 * SIIT, NAT64 well-known, 6to4, or Teredo transition prefixes.
 */
export function isSpecialIpv6(addr: bigint): boolean {
  if (SPECIAL_IPV6_CIDRS.some(cidr => matchesIpv6Cidr(addr, cidr))) return true;

  if (
    matchesIpv6Cidr(addr, IPV4_MAPPED_PREFIX) ||
    matchesIpv6Cidr(addr, IPV4_COMPATIBLE_PREFIX) ||
    matchesIpv6Cidr(addr, SIIT_PREFIX) ||
    matchesIpv6Cidr(addr, NAT64_WELL_KNOWN_PREFIX)
  ) {
    return isSpecialIpv4(Number(addr & IPV4_MASK_32));
  }

  if (matchesIpv6Cidr(addr, SIX_TO_FOUR_PREFIX)) {
    return isSpecialIpv4(Number((addr >> 80n) & IPV4_MASK_32));
  }

  if (matchesIpv6Cidr(addr, TEREDO_PREFIX)) {
    const clientIpv4 = (Number(addr & IPV4_MASK_32) ^ 0xffffffff) >>> 0;
    const serverIpv4 = Number((addr >> 64n) & IPV4_MASK_32);
    return isSpecialIpv4(clientIpv4) || isSpecialIpv4(serverIpv4);
  }

  return false;
}

/** Returns true when a host string is an IPv4 loopback (127.0.0.0/8) or IPv6 loopback (::1). */
export function isLoopbackIp(host: string): boolean {
  const ipv4 = parseIpv4(host);
  if (ipv4 !== undefined) return matchesIpv4Cidr(ipv4, IPV4_LOOPBACK_CIDR);
  if (host.includes(':')) return parseIpv6(host) === 1n;
  return false;
}

/**
 * Classifies a normalized host string as an IP literal (`public`, `special`, or `invalid`)
 * or `not-ip` when the string is a regular hostname.
 */
export function classifyIpLiteral(host: string): IpClassification {
  const ipv4 = parseIpv4(host);
  if (ipv4 !== undefined) return isSpecialIpv4(ipv4) ? 'special' : 'public';

  if (host.includes(':') || host.startsWith('[') || host.endsWith(']')) {
    const ipv6 = parseIpv6(host);
    if (ipv6 === undefined) return 'invalid';
    return isSpecialIpv6(ipv6) ? 'special' : 'public';
  }

  return 'not-ip';
}
