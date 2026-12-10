import type { Page } from 'playwright-core';
import type { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import { redactString } from '../redact.js';
import type { ActorSessionPool } from '../replay/actor-pool.js';
import {
  diffStates,
  formatTraceFailure,
  sanitizeFailure,
  sanitizeUrl,
  type CompletedTraceStep,
  type TraceFailurePhase,
  type TraceFieldDiff,
  type TraceReplayFailure,
} from './diagnostics.js';
import { createFaultScope, type FaultScope } from './fault-scope.js';
import {
  faultLookupKey,
  normalizeTraceFaults,
  parseTrace,
  type Trace,
  type TraceFaultItem,
  type TraceStep,
} from './schema.js';

export type TraceFaultCleanup = () => Promise<void> | void;

export interface TraceSetupContext {
  readonly trace: Trace;
  readonly browser?: JevBrowser;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly signal?: AbortSignal;
}

export interface TraceActionContext {
  readonly browser: JevBrowser;
  readonly page: Page;
  readonly step: TraceStep;
  readonly stepIndex: number;
  readonly actor?: string;
  readonly trace: Trace;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly signal?: AbortSignal;
}

export interface TraceEnvironmentContext {
  readonly browser?: JevBrowser;
  readonly page?: Page;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly faultScope: FaultScope;
  readonly step: TraceStep;
  readonly stepIndex: number;
  readonly actor?: string;
  readonly trace: Trace;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly signal?: AbortSignal;
}

export interface TraceFaultContext {
  readonly fault: TraceFaultItem;
  readonly browser?: JevBrowser;
  readonly page?: Page;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly faultScope: FaultScope;
  readonly trace: Trace;
  readonly signal?: AbortSignal;
}

export interface TraceOracleContext {
  readonly phase: 'init' | 'step';
  readonly stepIndex: number | null;
  readonly step?: TraceStep;
  readonly actor?: string;
  readonly expectedState: unknown;
  readonly browser?: JevBrowser;
  readonly page?: Page;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly trace: Trace;
  readonly signal?: AbortSignal;
}

export interface TraceOracleVerdict {
  readonly ok: boolean;
  readonly message?: string;
  readonly observedState?: unknown;
  readonly diffs?: readonly TraceFieldDiff[];
}

export type TraceActionHandler = (ctx: TraceActionContext) => Promise<void> | void;
export type TraceEnvironmentHandler = (ctx: TraceEnvironmentContext) => Promise<TraceFaultCleanup | void> | TraceFaultCleanup | void;
export type TraceFaultHandler = (ctx: TraceFaultContext) => Promise<TraceFaultCleanup | void> | TraceFaultCleanup | void;
export type TraceActorResolver = (actor: string | undefined, step: TraceStep | undefined) => Promise<JevBrowser> | JevBrowser;

export interface TraceReplayAdapter {
  /** Single-page JevBrowser instance (used when not mapping multiple actors). */
  readonly browser?: JevBrowser;
  /** Multi-tab or multi-Page actor mapping keyed by actor name. */
  readonly actors?: Readonly<Record<string, JevBrowser>>;
  /** Optional ActorSessionPool for dynamic multi-tab or isolated-context actor resolution. */
  readonly actorPool?: ActorSessionPool;
  /** Optional default actor key in `actors` when `step.actor` is omitted. */
  readonly defaultActor?: string;
  /** Optional dynamic resolver returning an existing JevBrowser for an actor/step. */
  readonly actorResolver?: TraceActorResolver;
  /** Optional setup hook executed once before `init` oracle verification. */
  readonly setup?: (ctx: TraceSetupContext) => Promise<void> | void;
  /** Action step handlers (`kind: "action"`), either a map by `step.action` or a catch-all function. */
  readonly actions: Readonly<Record<string, TraceActionHandler>> | TraceActionHandler;
  /** Environment step handlers (`kind: "environment"`), either a map by `step.action` or a catch-all function. */
  readonly environment?: Readonly<Record<string, TraceEnvironmentHandler>> | TraceEnvironmentHandler;
  /** Fault hooks for `trace.fault`, either a map by fault key or a catch-all function. May return teardown callbacks. */
  readonly faults?: Readonly<Record<string, TraceFaultHandler>> | TraceFaultHandler;
  /** Deterministic DOM/extracted state observer compared against `trace.init` and `step.state`. */
  readonly observe?: (ctx: TraceOracleContext) => Promise<unknown> | unknown;
  /** Deterministic post-init and post-step verifier (`until`, Playwright assertions, or structured verdict). */
  readonly verify?: (ctx: TraceOracleContext) => Promise<TraceOracleVerdict | void> | TraceOracleVerdict | void;
  /** Optional custom comparator used with `observe`. Defaults to `diffStates`. */
  readonly compareState?: (expected: unknown, observed: unknown, ctx: TraceOracleContext) => readonly TraceFieldDiff[];
}

export interface TraceReplayOptions {
  /** Maximum steps allowed when validating raw trace input (default 1000). */
  readonly maxSteps?: number;
  /** Optional AbortSignal to cancel replay cleanly. */
  readonly signal?: AbortSignal;
  /** When true, throws a BrowserError on replay failure instead of returning `{ ok: false }`. */
  readonly throwOnFailure?: boolean;
}

export interface TraceReplaySuccess {
  readonly ok: true;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly stepCount: number;
  readonly durationMs: number;
  readonly cleanupCount: number;
}

export interface TraceReplayFailed {
  readonly ok: false;
  readonly failure: TraceReplayFailure;
  readonly formattedFailure: string;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly stepCount: number;
  readonly durationMs: number;
  readonly cleanupCount: number;
  readonly cleanupErrors?: readonly string[];
}

export type TraceReplayResult = TraceReplaySuccess | TraceReplayFailed;

function safePageUrl(browser: JevBrowser | undefined): string | undefined {
  if (!browser) return undefined;
  try {
    if (browser.isClosed || browser.page.isClosed()) return undefined;
    return sanitizeUrl(browser.page.url());
  } catch {
    return undefined;
  }
}

function collectActorUrls(actors: Readonly<Record<string, JevBrowser>>): Record<string, string> | undefined {
  const entries: [string, string][] = [];
  for (const [name, browser] of Object.entries(actors)) {
    const url = safePageUrl(browser);
    if (url) entries.push([name, url]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return redactString(error.message);
  return redactString(String(error));
}

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function snapshotActors(adapter: TraceReplayAdapter): Readonly<Record<string, JevBrowser>> {
  const merged: Record<string, JevBrowser> = adapter.actors ? { ...adapter.actors } : {};
  if (adapter.actorPool) {
    for (const id of adapter.actorPool.actorIds()) {
      const session = adapter.actorPool.get(id);
      if (session) merged[id] = session.browser;
    }
  }
  return merged;
}

async function resolveBrowserForStep(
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

function resolveActionHandler(adapter: TraceReplayAdapter, action: string): TraceActionHandler {
  if (typeof adapter.actions === 'function') return adapter.actions;
  const handler = ownValue(adapter.actions, action);
  if (typeof handler !== 'function') {
    throw new BrowserError('INVALID_ARGUMENT', `No action handler registered for "${redactString(action)}".`);
  }
  return handler;
}

function resolveEnvironmentHandler(adapter: TraceReplayAdapter, action: string): TraceEnvironmentHandler {
  if (typeof adapter.environment === 'function') return adapter.environment;
  const handler = ownValue(adapter.environment, action);
  if (typeof handler !== 'function') {
    throw new BrowserError('INVALID_ARGUMENT', `No environment handler registered for "${redactString(action)}".`);
  }
  return handler;
}

function resolveFaultHandler(adapter: TraceReplayAdapter, fault: TraceFaultItem): TraceFaultHandler {
  if (typeof adapter.faults === 'function') return adapter.faults;
  const key = faultLookupKey(fault);
  const handler = key !== undefined ? ownValue(adapter.faults, key) : undefined;
  if (typeof handler === 'function') return handler;
  throw new BrowserError(
    'INVALID_ARGUMENT',
    `No fault handler registered for fault${key ? ` "${redactString(key)}"` : ''}.`,
  );
}

interface OracleCheckParams {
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

async function runDeterministicOracle(params: OracleCheckParams): Promise<TraceReplayFailure | undefined> {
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
      return buildFailure(`Oracle verify failed: ${errorMessage(error)}`, undefined, []);
    }
  }

  return undefined;
}

function makeFailure(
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

/**
 * Replays a materialized plain JSON statewalk trace against real JevBrowser/Playwright sessions.
 * Stateless post-exploration runner: validates input, runs init oracle, applies fault hooks with
 * guaranteed LIFO cleanup in `finally`, executes action/environment steps, and verifies post-step oracles.
 */
export async function replayTrace(
  traceInput: Trace | unknown,
  adapter: TraceReplayAdapter,
  options: TraceReplayOptions = {},
): Promise<TraceReplayResult> {
  if (!adapter || typeof adapter !== 'object') {
    throw new BrowserError('INVALID_ARGUMENT', 'replayTrace requires an adapter object.');
  }
  const trace = parseTrace(traceInput, { maxSteps: options.maxSteps });
  const startedAt = Date.now();
  const completedSteps: CompletedTraceStep[] = [];
  const faultScope = createFaultScope();
  const signal = options.signal;

  let primaryFailure: TraceReplayFailure | undefined;
  let cleanupCount = 0;
  let cleanupErrors: string[] = [];

  const checkAborted = (): void => {
    if (signal?.aborted) {
      throw new BrowserError('CANCELLED', 'Trace replay was cancelled.');
    }
  };

  try {
    checkAborted();
    if (adapter.setup) {
      try {
        await adapter.setup({
          trace,
          ...(adapter.browser ? { browser: adapter.browser } : {}),
          actors: snapshotActors(adapter),
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        primaryFailure = makeFailure('init', null, undefined, adapter.defaultActor, `Setup failed: ${errorMessage(error)}`, adapter.browser, snapshotActors(adapter), completedSteps);
      }
    }

    if (!primaryFailure) {
      checkAborted();
      let initBrowser: JevBrowser | undefined;
      try {
        initBrowser = await resolveBrowserForStep(adapter, adapter.defaultActor, undefined, false);
      } catch (error) {
        primaryFailure = makeFailure('init', null, undefined, adapter.defaultActor, `Init actor resolution failed: ${errorMessage(error)}`, adapter.browser, snapshotActors(adapter), completedSteps);
      }
        if (!primaryFailure) {
          primaryFailure = await runDeterministicOracle({
            adapter, trace, phase: 'init', stepIndex: null, actor: adapter.defaultActor,
            expectedState: trace.init, browser: initBrowser, actors: snapshotActors(adapter), completedSteps, signal,
          });
        }
    }

    if (!primaryFailure) {
      const faults = normalizeTraceFaults(trace.fault);
      if (faults.length > 0) {
        let faultBrowser: JevBrowser | undefined;
        try {
          faultBrowser = await resolveBrowserForStep(adapter, adapter.defaultActor, undefined, false);
        } catch (error) {
          primaryFailure = makeFailure('fault', null, undefined, adapter.defaultActor, `Fault actor resolution failed: ${errorMessage(error)}`, adapter.browser, snapshotActors(adapter), completedSteps);
        }
        if (!primaryFailure) {
          for (const fault of faults) {
            checkAborted();
            try {
              const handler = resolveFaultHandler(adapter, fault);
              const teardown = await handler({
                fault,
                ...(faultBrowser ? { browser: faultBrowser, page: faultBrowser.page } : {}),
                actors: snapshotActors(adapter),
                faultScope,
                trace,
                ...(signal ? { signal } : {}),
              });
              if (typeof teardown === 'function') faultScope.addDisposer(teardown, `fault(${faultLookupKey(fault) ?? 'custom'})`);
            } catch (error) {
              primaryFailure = makeFailure('fault', null, undefined, adapter.defaultActor, `Fault injection failed: ${errorMessage(error)}`, faultBrowser, snapshotActors(adapter), completedSteps);
              break;
            }
          }
        }
      }
    }

    if (!primaryFailure) {
      for (let i = 0; i < trace.steps.length; i += 1) {
        checkAborted();
        const step = trace.steps[i];
        if (!step) continue;
        const stepStart = Date.now();
        const actor = step.actor ?? adapter.defaultActor;
        let stepBrowser: JevBrowser | undefined;

        try {
          if (step.kind === 'action') {
            stepBrowser = await resolveBrowserForStep(adapter, actor, step, true);
            if (!stepBrowser) {
              throw new BrowserError('INVALID_ARGUMENT', 'Action step requires a resolved JevBrowser.');
            }
            const handler = resolveActionHandler(adapter, step.action);
            await handler({
              browser: stepBrowser,
              page: stepBrowser.page,
              step,
              stepIndex: i,
              ...(actor !== undefined ? { actor } : {}),
              trace,
              completedSteps: [...completedSteps],
              ...(signal ? { signal } : {}),
            });
          } else {
            stepBrowser = await resolveBrowserForStep(adapter, actor, step, false);
            const handler = resolveEnvironmentHandler(adapter, step.action);
            const teardown = await handler({
              ...(stepBrowser ? { browser: stepBrowser, page: stepBrowser.page } : {}),
              actors: snapshotActors(adapter),
              faultScope,
              step,
              stepIndex: i,
              ...(actor !== undefined ? { actor } : {}),
              trace,
              completedSteps: [...completedSteps],
              ...(signal ? { signal } : {}),
            });
            if (typeof teardown === 'function') faultScope.addDisposer(teardown, `environment(${step.action})`);
          }
        } catch (error) {
          primaryFailure = makeFailure(
            step.kind,
            i,
            step,
            actor,
            `${step.kind === 'action' ? 'Action' : 'Environment'} step failed: ${errorMessage(error)}`,
            stepBrowser,
            snapshotActors(adapter),
            completedSteps,
          );
          break;
        }

        const oracleFailure = await runDeterministicOracle({
          adapter, trace, phase: 'step', stepIndex: i, step, actor,
          expectedState: step.state, browser: stepBrowser, actors: snapshotActors(adapter), completedSteps, signal,
        });
        if (oracleFailure) {
          primaryFailure = oracleFailure;
          break;
        }

        const stepUrl = safePageUrl(stepBrowser);
        completedSteps.push({
          index: i,
          action: step.action,
          kind: step.kind,
          ...(actor !== undefined ? { actor } : {}),
          ...(step.param !== undefined ? { param: step.param } : {}),
          ...(stepUrl ? { url: stepUrl } : {}),
          durationMs: Date.now() - stepStart,
        });
      }
    }
  } finally {
    const cleanupResult = await faultScope.dispose();
    cleanupCount = cleanupResult.total;
    cleanupErrors = cleanupResult.errors.map(err => err.message);
  }

  if (cleanupErrors.length > 0 && !primaryFailure) {
    primaryFailure = makeFailure(
      'cleanup', null, undefined, adapter.defaultActor,
      `Fault cleanup failed: ${cleanupErrors.join('; ')}`,
      adapter.browser, snapshotActors(adapter), completedSteps,
    );
  }

  if (primaryFailure) {
    const formattedFailure = formatTraceFailure(primaryFailure);
    const durationMs = Date.now() - startedAt;
    const failedResult: TraceReplayFailed = {
      ok: false,
      failure: primaryFailure,
      formattedFailure,
      completedSteps,
      stepCount: trace.steps.length,
      durationMs,
      cleanupCount,
      ...(cleanupErrors.length > 0 ? { cleanupErrors } : {}),
    };
    if (options.throwOnFailure) {
      const code = primaryFailure.phase === 'oracle' ? 'ASSERTION_FAILED' : 'ACTION_FAILED';
      const err = new BrowserError(code, formattedFailure);
      err.details = { failure: primaryFailure };
      throw err;
    }
    return failedResult;
  }

  return {
    ok: true,
    completedSteps,
    stepCount: trace.steps.length,
    durationMs: Date.now() - startedAt,
    cleanupCount,
  };
}
