import { redactString } from './redact.js';

export interface ParsedHashRoute {
  prefix: '#/' | '#!/';
  path: string;
  query: string;
}

const INLINE_HASH_SECRET_RE =
  /((?:^|[&;/])(?:api_key|apikey|access_token|id_token|refresh_token|auth_token|token|secret|password|passwd|client_secret|session_id|sig|signature|x-api-key)=)[^&#/\s"'<>]+/gi;

/**
 * Classifies a URL fragment (`URL.hash`). Only SPA hash routes starting with `#/` or `#!/`
 * are recognized; plain DOM anchors (`#top`, `#section-2`) and OAuth key-value fragments
 * (`#access_token=...`, `#id_token=...`) return `undefined` so callers strip them.
 */
export function parseHashRoute(hash: string): ParsedHashRoute | undefined {
  const prefix = hash.startsWith('#!/') ? '#!/' : hash.startsWith('#/') ? '#/' : undefined;
  if (!prefix) return undefined;
  const rest = hash.slice(prefix.length);
  const secondaryHash = rest.indexOf('#');
  const primary = secondaryHash === -1 ? rest : rest.slice(0, secondaryHash);
  const queryIdx = primary.indexOf('?');
  const path = queryIdx === -1 ? primary : primary.slice(0, queryIdx);
  const query = queryIdx === -1 ? '' : primary.slice(queryIdx + 1);
  return { prefix, path, query };
}

/** Redacts inline secret assignments and known secret tokens inside a hash-route path segment. */
export function redactHashRoutePath(path: string): string {
  return redactString(path.replace(INLINE_HASH_SECRET_RE, '$1[REDACTED]'));
}

/**
 * Returns a sanitized SPA hash route (`#/path` or `#!/path`) with any hash-internal query
 * string dropped and embedded secret tokens redacted, or `''` for non-route fragments.
 */
export function sanitizeHashRoute(hash: string): string {
  const parsed = parseHashRoute(hash);
  if (!parsed) return '';
  return `${parsed.prefix}${redactHashRoutePath(parsed.path)}`;
}
