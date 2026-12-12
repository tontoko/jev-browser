import { redactSecrets, redactString } from '../redact.js';
import { isPlainObject, MAX_JSON_DEPTH, type JsonValue, type TraceStepKind } from './schema.js';

export type TraceFieldDiffReason = 'missing' | 'unexpected' | 'mismatch';

export interface TraceFieldDiff {
  readonly path: string;
  readonly expected: unknown;
  readonly observed: unknown;
  readonly reason: TraceFieldDiffReason;
}

export interface TraceStateDiffResult {
  readonly diffs: readonly TraceFieldDiff[];
  readonly truncated: boolean;
  readonly totalDiffs: number;
  readonly omittedCount: number;
}

export interface CompletedTraceStep {
  readonly index: number;
  readonly action: string;
  readonly kind: TraceStepKind;
  readonly actor?: string;
  readonly param?: JsonValue;
  readonly url?: string;
  readonly durationMs: number;
}

export type TraceFailurePhase = 'init' | 'action' | 'environment' | 'fault' | 'oracle' | 'cleanup';

export interface TraceReplayFailure {
  readonly phase: TraceFailurePhase;
  readonly stepIndex: number | null;
  readonly action?: string;
  readonly kind?: TraceStepKind;
  readonly param?: JsonValue;
  readonly actor?: string;
  readonly message: string;
  readonly expectedState?: unknown;
  readonly observedState?: unknown;
  readonly diffs: readonly TraceFieldDiff[];
  readonly diffsTruncated?: boolean;
  readonly omittedDiffCount?: number;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly url?: string;
  readonly urls?: Readonly<Record<string, string>>;
}

export const MAX_DIFF_ITEMS = 50;
const MAX_DIFF_DEPTH = MAX_JSON_DEPTH;
const MAX_DIFF_COUNT = 10_000;

/** Strips URL credentials, query parameters, and fragments, then redacts secret tokens. */
export function sanitizeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return redactString(parsed.href);
    }
    return redactString(`${parsed.protocol}${parsed.pathname}`);
  } catch {
    return redactString(trimmed.split(/[?#]/, 1)[0] ?? '[URL]');
  }
}

interface DiffCollector {
  readonly out: TraceFieldDiff[];
  total: number;
  truncated: boolean;
}

function recordDiff(collector: DiffCollector, diff: TraceFieldDiff): void {
  collector.total += 1;
  if (collector.out.length < MAX_DIFF_ITEMS) {
    collector.out.push(diff);
  } else {
    collector.truncated = true;
  }
}

function diffInner(
  expected: unknown,
  observed: unknown,
  path: string,
  depth: number,
  collector: DiffCollector,
): void {
  if (collector.total >= MAX_DIFF_COUNT) {
    collector.truncated = true;
    return;
  }
  if (Object.is(expected, observed)) return;
  if (depth > MAX_DIFF_DEPTH) {
    recordDiff(collector, { path, expected, observed, reason: 'mismatch' });
    return;
  }

  if (Array.isArray(expected) && Array.isArray(observed)) {
    const maxLen = Math.max(expected.length, observed.length);
    for (let i = 0; i < maxLen && collector.total < MAX_DIFF_COUNT; i += 1) {
      const elemPath = `${path}[${i}]`;
      if (i >= expected.length) {
        recordDiff(collector, { path: elemPath, expected: undefined, observed: observed[i], reason: 'unexpected' });
      } else if (i >= observed.length) {
        recordDiff(collector, { path: elemPath, expected: expected[i], observed: undefined, reason: 'missing' });
      } else {
        diffInner(expected[i], observed[i], elemPath, depth + 1, collector);
      }
    }
    return;
  }

  if (isPlainObject(expected) && isPlainObject(observed)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(observed)]);
    for (const key of [...keys].sort()) {
      if (collector.total >= MAX_DIFF_COUNT) {
        collector.truncated = true;
        break;
      }
      const fieldPath = path === '$' ? key : `${path}.${key}`;
      const inExpected = Object.hasOwn(expected, key);
      const inObserved = Object.hasOwn(observed, key);
      if (inExpected && !inObserved) {
        recordDiff(collector, { path: fieldPath, expected: expected[key], observed: undefined, reason: 'missing' });
      } else if (!inExpected && inObserved) {
        recordDiff(collector, { path: fieldPath, expected: undefined, observed: observed[key], reason: 'unexpected' });
      } else {
        diffInner(expected[key], observed[key], fieldPath, depth + 1, collector);
      }
    }
    return;
  }

  recordDiff(collector, { path, expected, observed, reason: 'mismatch' });
}

function redactDiagnosticValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) {
    const redactedSource = redactString(value.source);
    return redactedSource === value.source ? new RegExp(value.source, value.flags) : `[RegExp ${redactString(String(value))}]`;
  }
  seen.add(value);
  try {
    if (value instanceof Map) {
      const out = new Map<unknown, unknown>();
      for (const [k, v] of value.entries()) {
        out.set(redactDiagnosticValue(k, seen), redactDiagnosticValue(v, seen));
      }
      return out;
    }
    if (value instanceof Set) {
      const out = new Set<unknown>();
      for (const item of value.values()) {
        out.add(redactDiagnosticValue(item, seen));
      }
      return out;
    }
    if (Array.isArray(value)) {
      return value.map(item => redactDiagnosticValue(item, seen));
    }
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (typeof entry === 'string' || (Array.isArray(entry) && entry.every(item => typeof item === 'string'))) {
          out[key] = redactSecrets({ [key]: entry })[key];
        } else {
          out[key] = redactDiagnosticValue(entry, seen);
        }
      }
      return out;
    }
    const ctor = (value as { constructor?: { name?: string } }).constructor?.name;
    return redactString(`[${ctor || 'Object'}]`);
  } finally {
    seen.delete(value);
  }
}

function sanitizeDiffs(diffs: readonly TraceFieldDiff[]): TraceFieldDiff[] {
  return diffs.map(d => ({
    path: redactString(d.path),
    expected: redactDiagnosticValue(d.expected, new WeakSet()),
    observed: redactDiagnosticValue(d.observed, new WeakSet()),
    reason: d.reason,
  }));
}

/** Deterministically computes structured field diffs plus truncation metadata between expected and observed state. */
export function diffStatesWithMeta(expected: unknown, observed: unknown): TraceStateDiffResult {
  const collector: DiffCollector = { out: [], total: 0, truncated: false };
  diffInner(expected, observed, '$', 0, collector);
  const diffs = sanitizeDiffs(collector.out);
  const omittedCount = Math.max(0, collector.total - diffs.length);
  return {
    diffs,
    truncated: collector.truncated || omittedCount > 0,
    totalDiffs: collector.total,
    omittedCount,
  };
}

/** Deterministically computes structured field diffs between expected model state and observed browser state. */
export function diffStates(expected: unknown, observed: unknown): TraceFieldDiff[] {
  return [...diffStatesWithMeta(expected, observed).diffs];
}

/** Recursively redacts secrets and sanitizes URLs across a TraceReplayFailure payload. */
export function sanitizeFailure(failure: TraceReplayFailure): TraceReplayFailure {
  const sanitizedUrls = failure.urls
    ? Object.fromEntries(Object.entries(failure.urls).map(([actor, raw]) => [redactString(actor), sanitizeUrl(raw)]))
    : undefined;

  const sanitizedSteps: CompletedTraceStep[] = failure.completedSteps.map(step => ({
    index: step.index,
    action: redactString(step.action),
    kind: step.kind,
    ...(step.actor !== undefined ? { actor: redactString(step.actor) } : {}),
    ...(step.param !== undefined ? { param: redactSecrets(step.param) } : {}),
    ...(step.url !== undefined ? { url: sanitizeUrl(step.url) } : {}),
    durationMs: step.durationMs,
  }));

  return {
    phase: failure.phase,
    stepIndex: failure.stepIndex,
    ...(failure.action !== undefined ? { action: redactString(failure.action) } : {}),
    ...(failure.kind !== undefined ? { kind: failure.kind } : {}),
    ...(failure.param !== undefined ? { param: redactSecrets(failure.param) } : {}),
    ...(failure.actor !== undefined ? { actor: redactString(failure.actor) } : {}),
    message: redactString(failure.message),
    ...(failure.expectedState !== undefined ? { expectedState: redactDiagnosticValue(failure.expectedState, new WeakSet()) } : {}),
    ...(failure.observedState !== undefined ? { observedState: redactDiagnosticValue(failure.observedState, new WeakSet()) } : {}),
    diffs: sanitizeDiffs(failure.diffs),
    ...(failure.diffsTruncated ? { diffsTruncated: true } : {}),
    ...(failure.omittedDiffCount !== undefined && failure.omittedDiffCount > 0 ? { omittedDiffCount: failure.omittedDiffCount } : {}),
    completedSteps: sanitizedSteps,
    ...(failure.url !== undefined ? { url: sanitizeUrl(failure.url) } : {}),
    ...(sanitizedUrls !== undefined ? { urls: sanitizedUrls } : {}),
  };
}

function formatDiagnosticValue(value: unknown, seen: WeakSet<object>): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0';
    if (Number.isNaN(value)) return 'NaN';
    if (value === Number.POSITIVE_INFINITY) return 'Infinity';
    if (value === Number.NEGATIVE_INFINITY) return '-Infinity';
    return String(value);
  }
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return String(value);
  if (typeof value === 'function') return '[Function]';
  if (typeof value === 'object') {
    if (seen.has(value)) return '"[Circular]"';
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? 'Date(Invalid Date)' : `Date(${value.toISOString()})`;
    }
    if (value instanceof RegExp) return String(value);
    seen.add(value);
    try {
      if (value instanceof Map) {
        const entries = [...value.entries()]
          .slice(0, 10)
          .map(([k, v]) => `${formatDiagnosticValue(k, seen)} => ${formatDiagnosticValue(v, seen)}`);
        if (value.size > 10) entries.push(`... +${value.size - 10}`);
        return `Map(${value.size}) {${entries.join(', ')}}`;
      }
      if (value instanceof Set) {
        const items = [...value.values()].slice(0, 10).map(v => formatDiagnosticValue(v, seen));
        if (value.size > 10) items.push(`... +${value.size - 10}`);
        return `Set(${value.size}) {${items.join(', ')}}`;
      }
      if (Array.isArray(value)) {
        return `[${value.map(item => formatDiagnosticValue(item, seen)).join(',')}]`;
      }
      if (isPlainObject(value)) {
        const entries = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}:${formatDiagnosticValue(v, seen)}`);
        return `{${entries.join(',')}}`;
      }
      const ctor = (value as { constructor?: { name?: string } }).constructor?.name;
      return `[${ctor || 'Object'}]`;
    } finally {
      seen.delete(value);
    }
  }
  return '[Unserializable]';
}

function safeJson(value: unknown): string {
  try {
    return redactString(formatDiagnosticValue(value, new WeakSet()));
  } catch {
    return '[Unserializable]';
  }
}

/** Formats a crisp, redacted diagnostic report for a failed trace replay. */
export function formatTraceFailure(failure: TraceReplayFailure): string {
  const safe = sanitizeFailure(failure);
  const location = safe.stepIndex === null ? safe.phase : `step ${safe.stepIndex} (${safe.phase})`;
  const lines: string[] = [`Trace replay failed at ${location}: ${safe.message}`];

  const meta: string[] = [];
  if (safe.action !== undefined) meta.push(`action=${safe.action}`);
  if (safe.kind !== undefined) meta.push(`kind=${safe.kind}`);
  if (safe.actor !== undefined) meta.push(`actor=${safe.actor}`);
  if (safe.param !== undefined) meta.push(`param=${safeJson(safe.param)}`);
  if (meta.length > 0) lines.push(`Step: ${meta.join(' | ')}`);

  if (safe.url) lines.push(`URL: ${safe.url}`);
  if (safe.urls && Object.keys(safe.urls).length > 0) {
    const entries = Object.entries(safe.urls)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([actor, url]) => `${actor}=${url}`);
    lines.push(`Actor URLs: ${entries.join(', ')}`);
  }

  if (safe.expectedState !== undefined) lines.push(`Expected state: ${safeJson(safe.expectedState)}`);
  if (safe.observedState !== undefined) lines.push(`Observed state: ${safeJson(safe.observedState)}`);

  if (safe.diffs.length > 0) {
    lines.push('Diffs:');
    for (const diff of safe.diffs) {
      lines.push(`  - ${diff.path} (${diff.reason}): expected=${safeJson(diff.expected)} observed=${safeJson(diff.observed)}`);
    }
    if (safe.diffsTruncated) {
      const omitted = safe.omittedDiffCount;
      lines.push(
        omitted !== undefined && omitted > 0
          ? `  ... (${omitted} more diff${omitted === 1 ? '' : 's'} truncated at limit ${MAX_DIFF_ITEMS})`
          : `  ... (additional diffs truncated at limit ${MAX_DIFF_ITEMS})`,
      );
    }
  }

  if (safe.completedSteps.length > 0) {
    const prefix = safe.completedSteps
      .map(step => `[${step.index}] ${step.kind}:${step.action}${step.actor ? `@${step.actor}` : ''}`)
      .join(' -> ');
    lines.push(`Completed prefix (${safe.completedSteps.length}): ${prefix}`);
  } else {
    lines.push('Completed prefix (0): <none>');
  }

  return redactString(lines.join('\n'));
}
