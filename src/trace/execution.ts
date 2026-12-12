import type { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import { redactString } from '../redact.js';
import {
  type CompletedTraceStep,
  diffStates,
  sanitizeFailure,
  sanitizeUrl,
  type TraceFailurePhase,
  type TraceFieldDiff,
  type TraceReplayFailure,
} from './diagnostics.js';
import { faultLookupKey, type Trace, type TraceFaultItem, type TraceStep } from './schema.js';
import type {
  TraceActionHandler,
  TraceEnvironmentHandler,
  TraceFaultHandler,
  TraceOracleContext,
  TraceReplayAdapter,
} from './types.js';

export function isCancelledError(error: unknown): error is BrowserError {
  return error instanceof BrowserError && error.code === 'CANCELLED';
}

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

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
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
    if (adapter.browser && !actors) return adapter.browser;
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
      completedSteps: [...completedSteps],
      ...(safePageUrl(browser) ? { url: safePageUrl(browser) } : {}),
      ...(collectActorUrls(actors) ? { urls: collectActorUrls(actors) } : {}),
    });

  if (adapter.observe && expectedState !== undefined) {
    try {
      const observedState = await adapter.observe(oracleCtx);
      const diffs = adapter.compareState
        ? adapter.compareState(expectedState, observedState, oracleCtx)
        : diffStates(expectedState, observedState);
      if (diffs.length > 0) {
        return buildFailure(
          `Observed browser state diverged from expected ${phase === 'init' ? 'init' : 'step'} state (${diffs.length} diff${diffs.length === 1 ? '' : 's'}).`,
          observedState,
          diffs,
        );
      }
    } catch (error) {
      if (isCancelledError(error)) throw error;
      return buildFailure(`Oracle observe failed: ${errorMessage(error)}`, undefined, []);
    }
  }

  if (adapter.verify) {
    try {
      const verdict = await adapter.verify(oracleCtx);
      if (verdict && verdict.ok === false) {
        const diffs =
          verdict.diffs ??
          (expectedState !== undefined && verdict.observedState !== undefined
            ? diffStates(expectedState, verdict.observedState)
            : []);
        return buildFailure(
          verdict.message ?? `Deterministic oracle verification failed at ${phase === 'init' ? 'init' : `step ${stepIndex}`}.`,
          verdict.observedState,
          diffs,
        );
      }
    } catch (error) {
      if (isCancelledError(error)) throw error;
      return buildFailure(`Oracle verify failed: ${errorMessage(error)}`, undefined, []);
    }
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
  cleanupErrors?: readonly string[],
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
    ...(cleanupErrors && cleanupErrors.length > 0 ? { cleanupErrors } : {}),
  });
}

export function enrichCancellationError(
  error: BrowserError,
  cleanupErrors: readonly string[],
  cleanupCount: number,
): BrowserError {
  const redactedErrors = cleanupErrors.map(msg => redactString(msg));
  const existingDetails = error.details ? { ...error.details } : {};
  if (redactedErrors.length > 0) {
    const baseMessage = redactString(error.message || 'Trace replay was cancelled.');
    error.message = `${baseMessage} Fault cleanup failed (${redactedErrors.length}/${cleanupCount}): ${redactedErrors.join('; ')}`;
    error.details = {
      ...existingDetails,
      cleanupCount,
      cleanupErrors: redactedErrors,
    };
  } else if (cleanupCount > 0) {
    error.details = {
      ...existingDetails,
      cleanupCount,
    };
  }
  return error;
}
