/**
 * Pure same-document route identity helpers for client-side routed SPAs.
 * Matches documents by normalized origin + pathname so query/hash updates
 * (e.g. `history.replaceState` analytics/scroll sync) do not cause false staleness.
 */
export function routeIdentityKey(rawURL: string): string {
  try {
    const parsed = new URL(rawURL);
    if (parsed.origin && parsed.origin !== 'null') {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.protocol}${parsed.pathname}`;
  } catch {
    return rawURL.split(/[?#]/, 1)[0] ?? rawURL;
  }
}

export function sameRouteIdentity(left: string, right: string): boolean {
  return routeIdentityKey(left) === routeIdentityKey(right);
}
