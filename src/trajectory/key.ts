import { QUOTED_LITERAL_RE } from '../actions.js';
import { flattenInputs } from '../bindings.js';
import { normalizeTextForCache, normalizeURLForCache, normalizedCacheKey, type CacheNormalizeOptions } from '../cache-key.js';
import type { RunOptions, Snapshot } from '../types.js';
import type { TrajectoryStep } from './store.js';

export function pageFingerprint(snapshot: Snapshot, normalizeOptions?: CacheNormalizeOptions): string {
  const route = normalizeURLForCache(snapshot.url, normalizeOptions);
  const headings = snapshot.texts
    .filter(t => t.role === 'heading')
    .slice(0, 8)
    .map(t => normalizeTextForCache(t.text, normalizeOptions));
  const fields = [...new Set(snapshot.elements.map(e => e.fieldName).filter((n): n is string => Boolean(n)))].sort().slice(0, 24);
  return normalizedCacheKey({ route, headings, fields }, normalizeOptions);
}

/**
 * Replaces quoted literals ("...", 「...」, “...”) with indexed `<quoted_N>` placeholders
 * using the same matcher as `inputBindings`, then normalizes text for cache keys.
 */
export function canonicalizeInstructionForTrajectory(
  instruction: string,
  normalizeOptions?: CacheNormalizeOptions,
): string {
  let index = 0;
  const parameterized = instruction.replace(QUOTED_LITERAL_RE, () => `<quoted_${index++}>`);
  return normalizeTextForCache(parameterized, normalizeOptions);
}

export function countQuotedLiterals(instruction: string): number {
  let count = 0;
  for (const _match of instruction.matchAll(QUOTED_LITERAL_RE)) count += 1;
  return count;
}

/**
 * True only when a single-step `act()` binds the sole quoted literal via `step.valueKey`,
 * ensuring quoted label clicks (e.g. `Click "Save"` vs `Click "Delete"`) and multi-quote
 * target labels never collide under a parameterized key.
 */
export function isQuotedBoundStep(step: TrajectoryStep | undefined, instruction: string): boolean {
  if (!step || typeof step.valueKey !== 'string') return false;
  return countQuotedLiterals(instruction) === 1 && step.valueKey === 'quoted_0';
}

export function actTrajectoryKeyFor(
  instruction: string,
  startURL: string,
  valueKeys: string[],
  normalizeOptions?: CacheNormalizeOptions,
  options?: { parameterizeQuotes?: boolean },
): string {
  const parameterizeQuotes = options?.parameterizeQuotes ?? true;
  const canonicalInstruction = parameterizeQuotes
    ? canonicalizeInstructionForTrajectory(instruction, normalizeOptions)
    : normalizeTextForCache(instruction, normalizeOptions);
  return normalizedCacheKey(
    {
      kind: 'act',
      instruction: canonicalInstruction,
      startRoute: normalizeURLForCache(startURL, normalizeOptions),
      valueKeys: [...valueKeys].sort(),
    },
    normalizeOptions,
  );
}

export function trajectoryKeyFor(
  instruction: string,
  startURL: string,
  options: RunOptions,
  normalizeOptions?: CacheNormalizeOptions,
): string {
  const inputPaths = options.values ? flattenInputs(options.values).map(i => i.path) : [];
  return normalizedCacheKey(
    {
      instruction: canonicalizeInstructionForTrajectory(instruction, normalizeOptions),
      startRoute: normalizeURLForCache(startURL, normalizeOptions),
      inputPaths,
    },
    normalizeOptions,
  );
}
