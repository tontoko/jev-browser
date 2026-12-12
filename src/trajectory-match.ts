import { normalizeTextForCache, type CacheNormalizeOptions } from './cache-key.js';
import type { SemanticLocatorSpec } from './trajectory/store.js';
import type { ElementInfo, Snapshot } from './types.js';

const COUNTER_SUFFIX_RE = /^(.*\S)\s*\(\s*\d+(?:\s+([a-z]+))?\s*\)$/i;
const NON_COUNTER_UNITS = new Set([
  'usd', 'eur', 'gbp', 'jpy', 'cad', 'aud', 'chf', 'cny', 'krw', 'inr', 'brl', 'mxn',
  'gb', 'mb', 'tb', 'kb', 'mo', 'yr', 'v', 'ver', 'version', 'id', 'no', 'num', 'tier', 'plan',
]);

function normalizeCounterLabel(label: string): string | undefined {
  const match = COUNTER_SUFFIX_RE.exec(label.trim());
  if (!match) return undefined;
  const base = match[1]?.trim();
  if (!base) return undefined;
  const unit = match[2];
  if (unit && NON_COUNTER_UNITS.has(unit.toLowerCase())) return undefined;
  return unit ? `${base} (<n> ${unit})` : `${base} (<n>)`;
}

/**
 * Resolves a semantic locator against the current live Snapshot without CSS selectors or LLM calls.
 * Returns undefined if zero or multiple ambiguous elements match (triggering safe fallback).
 * Whenever spec.context is non-empty, every tier requires an exact normalized context match.
 */
export function matchSemanticElement(
  snapshot: Snapshot,
  spec: SemanticLocatorSpec,
  normalizeOptions?: CacheNormalizeOptions,
): ElementInfo | undefined {
  const norm = (s: string | undefined) => normalizeTextForCache(s ?? '', normalizeOptions);
  const requiredContext = spec.context ? norm(spec.context) : undefined;
  const enabled = snapshot.elements.filter(
    el => !el.disabled && el.frame === spec.frame && (requiredContext === undefined || norm(el.context) === requiredContext),
  );
  const specCounterLabel = spec.name ? normalizeCounterLabel(norm(spec.name)) : undefined;

  const filters: ((el: ElementInfo) => boolean)[] = [
    el =>
      el.role === spec.role &&
      norm(el.name) === spec.name &&
      el.tag === spec.tag &&
      (el.fieldName ?? '') === (spec.fieldName ?? '') &&
      (el.inputType ?? '') === (spec.inputType ?? '') &&
      norm(el.formName) === (spec.formName ?? ''),
    el =>
      el.role === spec.role &&
      norm(el.name) === spec.name &&
      el.tag === spec.tag &&
      (el.fieldName ?? '') === (spec.fieldName ?? ''),
    el =>
      el.role === spec.role &&
      norm(el.name) === spec.name &&
      el.tag === spec.tag &&
      norm(el.context) === (spec.context ?? ''),
    el => el.role === spec.role && norm(el.name) === spec.name && el.tag === spec.tag,
    el =>
      Boolean(spec.fieldName) &&
      el.tag === spec.tag &&
      el.fieldName === spec.fieldName &&
      (el.inputType ?? '') === (spec.inputType ?? ''),
    el => Boolean(spec.name) && el.role === spec.role && norm(el.name) === spec.name,
    // Tolerate dynamic numeric counters only inside explicit parenthesized counter suffixes (e.g. "Save (3 items)" vs "Save (7 items)").
    el => {
      if (!specCounterLabel) return false;
      const elCounterLabel = normalizeCounterLabel(norm(el.name));
      return el.role === spec.role && el.tag === spec.tag && elCounterLabel === specCounterLabel;
    },
  ];

  for (const predicate of filters) {
    const matches = enabled.filter(predicate);
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}
