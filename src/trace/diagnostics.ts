import { redactSecrets, redactString } from '../redact.js';
import type { JsonValue, TraceStepKind } from './schema.js';

export type TraceFieldDiffReason = 'missing' | 'unexpected' | 'mismatch';

export interface TraceFieldDiff {
  readonly path: string;
  readonly expected: unknown;
  readonly observed: unknown;
  readonly reason: TraceFieldDiffReason;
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
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly url?: string;
  readonly urls?: Readonly<Record<string, string>>;
  readonly cleanupErrors?: readonly string[];
}

const MAX_DIFF_ITEMS = 50;
const MAX_DIFF_DEPTH = 16;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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

function diffInner(
  expected: unknown,
  observed: unknown,
  path: string,
  depth: number,
  out: TraceFieldDiff[],
): void {
  if (out.length >= MAX_DIFF_ITEMS) return;
  if (Object.is(expected, observed)) return;
  if (depth >= MAX_DIFF_DEPTH) {
    out.push({ path, expected, observed, reason: 'mismatch' });
    return;
  }

  if (Array.isArray(expected) && Array.isArray(observed)) {
    const maxLen = Math.max(expected.length, observed.length);
    for (let i = 0; i < maxLen && out.length < MAX_DIFF_ITEMS; i += 1) {
      const elemPath = `${path}[${i}]`;
      if (i >= expected.length) {
        out.push({ path: elemPath, expected: undefined, observed: observed[i], reason: 'unexpected' });
      } else if (i >= observed.length) {
        out.push({ path: elemPath, expected: expected[i], observed: undefined, reason: 'missing' });
      } else {
        diffInner(expected[i], observed[i], elemPath, depth + 1, out);
      }
    }
    return;
  }

  if (isRecord(expected) && isRecord(observed)) {
    const keys = new Set([...Object.keys(expected), ...Object.keys(observed)]);
    for (const key of [...keys].sort()) {
      if (out.length >= MAX_DIFF_ITEMS) break;
      const fieldPath = path === '$' ? key : `${path}.${key}`;
      const inExpected = Object.hasOwn(expected, key);
      const inObserved = Object.hasOwn(observed, key);
      if (inExpected && !inObserved) {
        out.push({ path: fieldPath, expected: expected[key], observed: undefined, reason: 'missing' });
      } else if (!inExpected && inObserved) {
        out.push({ path: fieldPath, expected: undefined, observed: observed[key], reason: 'unexpected' });
      } else {
        diffInner(expected[key], observed[key], fieldPath, depth + 1, out);
      }
    }
    return;
  }

  out.push({ path, expected, observed, reason: 'mismatch' });
}

/** Deterministically computes structured field diffs between expected model state and observed browser state. */
export function diffStates(expected: unknown, observed: unknown): TraceFieldDiff[] {
  const diffs: TraceFieldDiff[] = [];
  diffInner(expected, observed, '$', 0, diffs);
  return redactSecrets(diffs);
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

  const sanitizedCleanupErrors =
    failure.cleanupErrors && failure.cleanupErrors.length > 0
      ? failure.cleanupErrors.map(err => redactString(err))
      : undefined;

  return {
    phase: failure.phase,
    stepIndex: failure.stepIndex,
    ...(failure.action !== undefined ? { action: redactString(failure.action) } : {}),
    ...(failure.kind !== undefined ? { kind: failure.kind } : {}),
    ...(failure.param !== undefined ? { param: redactSecrets(failure.param) } : {}),
    ...(failure.actor !== undefined ? { actor: redactString(failure.actor) } : {}),
    message: redactString(failure.message),
    ...(failure.expectedState !== undefined ? { expectedState: redactSecrets(failure.expectedState) } : {}),
    ...(failure.observedState !== undefined ? { observedState: redactSecrets(failure.observedState) } : {}),
    diffs: redactSecrets(failure.diffs.map(d => ({
      path: redactString(d.path),
      expected: d.expected,
      observed: d.observed,
      reason: d.reason,
    }))),
    completedSteps: sanitizedSteps,
    ...(failure.url !== undefined ? { url: sanitizeUrl(failure.url) } : {}),
    ...(sanitizedUrls !== undefined ? { urls: sanitizedUrls } : {}),
    ...(sanitizedCleanupErrors ? { cleanupErrors: sanitizedCleanupErrors } : {}),
  };
}

function safeJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return redactString(JSON.stringify(value));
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
  }

  if (safe.completedSteps.length > 0) {
    const prefix = safe.completedSteps
      .map(step => `[${step.index}] ${step.kind}:${step.action}${step.actor ? `@${step.actor}` : ''}`)
      .join(' -> ');
    lines.push(`Completed prefix (${safe.completedSteps.length}): ${prefix}`);
  } else {
    lines.push('Completed prefix (0): <none>');
  }

  if (safe.cleanupErrors && safe.cleanupErrors.length > 0) {
    lines.push('Cleanup errors:');
    for (const cleanupErr of safe.cleanupErrors) {
      lines.push(`  - ${cleanupErr}`);
    }
  }

  return redactString(lines.join('\n'));
}
