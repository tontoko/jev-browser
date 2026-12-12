import type { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import { redactString } from '../redact.js';
import {
  diffStatesWithMeta,
  MAX_DIFF_ITEMS,
  sanitizeFailure,
  sanitizeUrl,
  type CompletedTraceStep,
  type TraceFailurePhase,
  type TraceFieldDiff,
  type TraceFieldDiffReason,
  type TraceReplayFailure,
} from './diagnostics.js';
import {
  faultLookupKey,
  isPlainObject,
  type Trace,
  type TraceFaultItem,
  type TraceStep,
} from './schema.js';
import type {
  TraceActionHandler,
  TraceEnvironmentHandler,
  TraceFaultHandler,
  TraceOracleContext,
  TraceReplayAdapter,
  TraceReplayOptions,
} from './types.js';

const VALID_DIFF_REASONS: ReadonlySet<string> = new Set<TraceFieldDiffReason>([
  'missing',
  'unexpected',
  'mismatch',
]);

export function safePageUrl(browser: JevBrowser | undefined): string | undefined {
  if (!browser) return undefined;
  try {
    if (browser.isClosed || browser.page.isClosed()) return undefined;
    return sanitizeUrl(browser.page.url());
  } catch {
    return undefined;
  }
}

export function collectActorUrls(actors: Readonly<Record<string, JevBrowser>>): Record<string, string> | undefined {
  const entries: [string, string][] = [];
  for (const [name, browser] of Object.entries(actors)) {
    const url = safePageUrl(browser);
    if (url) entries.push([name, url]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return redactString(error.message);
  return redactString(String(error));
}

export function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function snapshotActors(adapter: TraceReplayAdapter): Readonly<Record<string, JevBrowser>> {
  const merged: Record<string, JevBrowser> = adapter.actors ? { ...adapter.actors } : {};
  if (adapter.actorPool) {
    for (const id of adapter.actorPool.actorIds()) {
      const session = adapter.actorPool.get(id);
      if (session) merged[id] = session.browser;
    }
  }
  return merged;
}

function describeValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') {
    const ctor = (value as { constructor?: { name?: string } }).constructor?.name;
    return ctor && ctor !== 'Object' ? ctor : 'object';
  }
  return typeof value;
}

function isValidTraceFieldDiff(value: unknown): value is TraceFieldDiff {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.path === 'string' &&
    value.path.length > 0 &&
    typeof value.reason === 'string' &&
    VALID_DIFF_REASONS.has(value.reason)
  );
}

function validateDiffArray(raw: unknown, sourceLabel: string): { diffs: TraceFieldDiff[]; truncated: boolean; omittedCount: number } | { error: string } {
  if (!Array.isArray(raw)) {
    return { error: `Invalid ${sourceLabel}: expected an array of TraceFieldDiff entries, got ${describeValueType(raw)}.` };
  }
  const diffs: TraceFieldDiff[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isValidTraceFieldDiff(entry)) {
      return {
        error: `Invalid ${sourceLabel} entry at index ${i}: expected plain object with non-empty string \`path\` and \`reason\` ('missing' | 'unexpected' | 'mismatch').`,
      };
    }
    if (diffs.length < MAX_DIFF_ITEMS) {
      diffs.push(entry);
    }
  }
  const omittedCount = Math.max(0, raw.length - diffs.length);
  return { diffs, truncated: omittedCount > 0, omittedCount };
}

/**
 * Rejects trace/adapter combinations that would silently alias named actors onto a single `adapter.browser`.
 */
export function assertValidActorConfig(trace: Trace, adapter: TraceReplayAdapter): void {
  if (!adapter.browser || adapter.actors || adapter.actorPool || adapter.actorResolver) return;
  const namedActors = new Set<string>();
  if (adapter.defaultActor !== undefined) namedActors.add(adapter.defaultActor);
  for (const step of trace.steps) {
    if (step.actor !== undefined) namedActors.add(step.actor);
  }
  if (namedActors.size === 0) return;
  const list = [...namedActors].sort().map(name => `"${redactString(name)}"`).join(', ');
  throw new BrowserError(
    'INVALID_ARGUMENT',
    `Trace references named actor(s) (${list}) but only single \`adapter.browser\` is configured; provide \`actors\`, \`actorPool\`, or \`actorResolver\` to prevent silent actor aliasing.`,
  );
}

export async function resolveBrowserForStep(
  adapter: TraceReplayAdapter,
  actor: string | undefined,
  step: TraceStep | undefined,
  required: boolean,
): Promise<JevBrowser | undefined> {
  if (adapter.actorResolver) {
    return await adapter.actorResolver(actor, step);
  }
  if (adapter.actorPool) {
    if (actor !== undefined || required) {
      return (await adapter.actorPool.acquire(actor)).browser;
    }
    return adapter.actorPool.get(adapter.defaultActor)?.browser;
  }
  const actors = adapter.actors;
  if (actor !== undefined) {
    const found = ownValue(actors, actor);
    if (found) return found;
    if (adapter.browser && !actors) {
      throw new BrowserError(
        'INVALID_ARGUMENT',
        `Cannot alias named actor "${redactString(actor)}" onto single \`adapter.browser\`; configure \`actors\`, \`actorPool\`, or \`actorResolver\`.`,
      );
    }
    if (required) {
      throw new BrowserError('INVALID_ARGUMENT', `No JevBrowser registered for actor "${redactString(actor)}".`);
    }
    return undefined;
  }
  if (adapter.browser) return adapter.browser;
  if (adapter.defaultActor) {
    const defaultBrowser = ownValue(actors, adapter.defaultActor);
    if (defaultBrowser) return defaultBrowser;
  }
  if (actors) {
    const keys = Object.keys(actors);
    if (keys.length === 1 && keys[0] !== undefined) return ownValue(actors, keys[0]);
  }
  if (required) {
    throw new BrowserError('INVALID_ARGUMENT', 'No JevBrowser configured for trace step; provide `browser`, `actors` + `actor`/`defaultActor`, or `actorResolver`.');
  }
  return undefined;
}

export function resolveActionHandler(adapter: TraceReplayAdapter, action: string): TraceActionHandler {
  if (typeof adapter.actions === 'function') return adapter.actions;
  const handler = ownValue(adapter.actions, action);
  if (typeof handler !== 'function') {
    throw new BrowserError('INVALID_ARGUMENT', `No action handler registered for "${redactString(action)}".`);
  }
  return handler;
}

export function resolveEnvironmentHandler(adapter: TraceReplayAdapter, action: string): TraceEnvironmentHandler {
  if (typeof adapter.environment === 'function') return adapter.environment;
  const handler = ownValue(adapter.environment, action);
  if (typeof handler !== 'function') {
    throw new BrowserError('INVALID_ARGUMENT', `No environment handler registered for "${redactString(action)}".`);
  }
  return handler;
}

export function resolveFaultHandler(adapter: TraceReplayAdapter, fault: TraceFaultItem): TraceFaultHandler {
  if (typeof adapter.faults === 'function') return adapter.faults;
  const key = faultLookupKey(fault);
  const handler = key !== undefined ? ownValue(adapter.faults, key) : undefined;
  if (typeof handler === 'function') return handler;
  throw new BrowserError(
    'INVALID_ARGUMENT',
    `No fault handler registered for fault${key ? ` "${redactString(key)}"` : ''}.`,
  );
}

export function isOracleRequired(options: TraceReplayOptions): boolean {
  return options.requireOracle ?? options.allowUnverified !== true;
}

export function validateOracleConfiguration(
  adapter: TraceReplayAdapter,
  options: TraceReplayOptions,
): string | undefined {
  if (adapter.observe !== undefined && typeof adapter.observe !== 'function') {
    return `Invalid adapter.observe: expected a function, got ${describeValueType(adapter.observe)}.`;
  }
  if (adapter.verify !== undefined && typeof adapter.verify !== 'function') {
    return `Invalid adapter.verify: expected a function, got ${describeValueType(adapter.verify)}.`;
  }
  if (adapter.compareState !== undefined && typeof adapter.compareState !== 'function') {
    return `Invalid adapter.compareState: expected a function, got ${describeValueType(adapter.compareState)}.`;
  }
  const hasOracle = typeof adapter.observe === 'function' || typeof adapter.verify === 'function';
  if (!hasOracle && isOracleRequired(options)) {
    return 'No deterministic oracle configured: provide `adapter.observe` or `adapter.verify`, or pass `{ allowUnverified: true }` / `{ requireOracle: false }` to opt out.';
  }
  return undefined;
}

export function makeFailure(
  phase: TraceFailurePhase,
  stepIndex: number | null,
  step: TraceStep | undefined,
  actor: string | undefined,
  message: string,
  browser: JevBrowser | undefined,
  actors: Readonly<Record<string, JevBrowser>>,
  completedSteps: readonly CompletedTraceStep[],
): TraceReplayFailure {
  return sanitizeFailure({
    phase,
    stepIndex,
    ...(step ? { action: step.action, kind: step.kind } : {}),
    ...(step?.param !== undefined ? { param: step.param } : {}),
    ...(actor !== undefined ? { actor } : {}),
    message,
    diffs: [],
    completedSteps: [...completedSteps],
    ...(safePageUrl(browser) ? { url: safePageUrl(browser) } : {}),
    ...(collectActorUrls(actors) ? { urls: collectActorUrls(actors) } : {}),
  });
}

export interface OracleCheckParams {
  readonly adapter: TraceReplayAdapter;
  readonly trace: Trace;
  readonly phase: 'init' | 'step';
  readonly stepIndex: number | null;
  readonly step?: TraceStep;
  readonly actor?: string;
  readonly expectedState: unknown;
  readonly browser?: JevBrowser;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly signal?: AbortSignal;
}

export async function runDeterministicOracle(params: OracleCheckParams): Promise<TraceReplayFailure | undefined> {
  const { adapter, trace, phase, stepIndex, step, actor, expectedState, browser, actors, completedSteps, signal } = params;
  const oracleCtx: TraceOracleContext = {
    phase,
    stepIndex,
    ...(step ? { step } : {}),
    ...(actor !== undefined ? { actor } : {}),
    expectedState,
    ...(browser ? { browser, page: browser.page } : {}),
    actors,
    trace,
    ...(signal ? { signal } : {}),
  };

  const buildFailure = (
    message: string,
    observedState: unknown,
    diffs: readonly TraceFieldDiff[],
    truncation?: { truncated: boolean; omittedCount: number },
  ): TraceReplayFailure =>
    sanitizeFailure({
      phase: 'oracle',
      stepIndex,
      ...(step ? { action: step.action, kind: step.kind } : {}),
      ...(step?.param !== undefined ? { param: step.param } : {}),
      ...(actor !== undefined ? { actor } : {}),
      message,
      ...(expectedState !== undefined ? { expectedState } : {}),
      ...(observedState !== undefined ? { observedState } : {}),
      diffs,
      ...(truncation?.truncated ? { diffsTruncated: true, omittedDiffCount: truncation.omittedCount } : {}),
      completedSteps: [...completedSteps],
      ...(safePageUrl(browser) ? { url: safePageUrl(browser) } : {}),
      ...(collectActorUrls(actors) ? { urls: collectActorUrls(actors) } : {}),
    });

  if (typeof adapter.observe === 'function' && expectedState !== undefined) {
    try {
      const observedState = await adapter.observe(oracleCtx);
      if (adapter.compareState) {
        const rawDiffs: unknown = adapter.compareState(expectedState, observedState, oracleCtx);
        const validated = validateDiffArray(rawDiffs, 'compareState result');
        if ('error' in validated) {
          return buildFailure(validated.error, observedState, []);
        }
        if (validated.diffs.length > 0) {
          const total = validated.diffs.length + validated.omittedCount;
          const summary = validated.truncated
            ? `${total} diffs; showing first ${validated.diffs.length}, ${validated.omittedCount} truncated`
            : `${total} diff${total === 1 ? '' : 's'}`;
          return buildFailure(
            `Observed browser state diverged from expected ${phase === 'init' ? 'init' : 'step'} state (${summary}).`,
            observedState,
            validated.diffs,
            validated,
          );
        }
      } else {
        const diffResult = diffStatesWithMeta(expectedState, observedState);
        if (diffResult.diffs.length > 0) {
          const summary = diffResult.truncated
            ? `${diffResult.totalDiffs} diffs; showing first ${diffResult.diffs.length}, ${diffResult.omittedCount} truncated`
            : `${diffResult.totalDiffs} diff${diffResult.totalDiffs === 1 ? '' : 's'}`;
          return buildFailure(
            `Observed browser state diverged from expected ${phase === 'init' ? 'init' : 'step'} state (${summary}).`,
            observedState,
            diffResult.diffs,
            diffResult,
          );
        }
      }
    } catch (error) {
      return buildFailure(`Oracle observe failed: ${errorMessage(error)}`, undefined, []);
    }
  }

  if (typeof adapter.verify === 'function') {
    try {
      const verdict: unknown = await adapter.verify(oracleCtx);
      if (verdict !== undefined) {
        if (!isPlainObject(verdict)) {
          return buildFailure(
            `Invalid oracle verify verdict: expected undefined or a plain object with boolean \`ok\`, got ${describeValueType(verdict)}.`,
            undefined,
            [],
          );
        }
        if (typeof verdict.ok !== 'boolean') {
          return buildFailure(
            `Invalid oracle verify verdict: expected boolean \`ok\`, got ${describeValueType(verdict.ok)}.`,
            verdict.observedState,
            [],
          );
        }
        if (verdict.message !== undefined && typeof verdict.message !== 'string') {
          return buildFailure(
            `Invalid oracle verify verdict: expected string \`message\`, got ${describeValueType(verdict.message)}.`,
            verdict.observedState,
            [],
          );
        }
        let validatedDiffs: { diffs: TraceFieldDiff[]; truncated: boolean; omittedCount: number } | undefined;
        if (verdict.diffs !== undefined) {
          const checked = validateDiffArray(verdict.diffs, 'verify verdict diffs');
          if ('error' in checked) {
            return buildFailure(checked.error, verdict.observedState, []);
          }
          validatedDiffs = checked;
        }
        if (verdict.ok === false) {
          let diffs: readonly TraceFieldDiff[];
          let truncation: { truncated: boolean; omittedCount: number } | undefined;
          if (validatedDiffs) {
            diffs = validatedDiffs.diffs;
            truncation = validatedDiffs;
          } else if (expectedState !== undefined && verdict.observedState !== undefined) {
            const computed = diffStatesWithMeta(expectedState, verdict.observedState);
            diffs = computed.diffs;
            truncation = computed;
          } else {
            diffs = [];
          }
          const msg =
            typeof verdict.message === 'string' && verdict.message.trim().length > 0
              ? verdict.message
              : `Deterministic oracle verification failed at ${phase === 'init' ? 'init' : `step ${stepIndex}`}.`;
          return buildFailure(msg, verdict.observedState, diffs, truncation);
        }
      }
    } catch (error) {
      return buildFailure(`Oracle verify failed: ${errorMessage(error)}`, undefined, []);
    }
  }

  return undefined;
}
