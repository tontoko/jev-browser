import type { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import { redactString } from '../redact.js';
import {
  formatTraceFailure,
  sanitizeFailure,
  type CompletedTraceStep,
  type TraceFailurePhase,
  type TraceReplayFailure,
} from './diagnostics.js';
import { createFaultScope } from './fault-scope.js';
import { collectActorUrls, errorMessage, runDeterministicOracle, safePageUrl } from './oracle.js';
import {
  faultLookupKey,
  normalizeTraceFaults,
  parseTrace,
  type Trace,
  type TraceFaultItem,
  type TraceStep,
} from './schema.js';
import type {
  TraceActionContext,
  TraceActionHandler,
  TraceActorResolver,
  TraceEnvironmentContext,
  TraceEnvironmentHandler,
  TraceFaultCleanup,
  TraceFaultContext,
  TraceFaultHandler,
  TraceObserveFn,
  TraceOracleContext,
  TraceOracleVerdict,
  TraceReplayAdapter,
  TraceReplayAdapterBase,
  TraceReplayFailed,
  TraceReplayOptions,
  TraceReplayResult,
  TraceReplaySuccess,
  TraceSetupContext,
  TraceVerifyFn,
  UnverifiedTraceReplayAdapter,
} from './types.js';

export type {
  TraceActionContext,
  TraceActionHandler,
  TraceActorResolver,
  TraceEnvironmentContext,
  TraceEnvironmentHandler,
  TraceFaultCleanup,
  TraceFaultContext,
  TraceFaultHandler,
  TraceObserveFn,
  TraceOracleContext,
  TraceOracleVerdict,
  TraceReplayAdapter,
  TraceReplayAdapterBase,
  TraceReplayFailed,
  TraceReplayOptions,
  TraceReplayResult,
  TraceReplaySuccess,
  TraceSetupContext,
  TraceVerifyFn,
  UnverifiedTraceReplayAdapter,
};

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function snapshotActors(adapter: UnverifiedTraceReplayAdapter): Readonly<Record<string, JevBrowser>> {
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
  adapter: UnverifiedTraceReplayAdapter,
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
      if (adapter.defaultActor !== undefined && actor === adapter.defaultActor) {
        return adapter.browser;
      }
      const boundNote =
        adapter.defaultActor !== undefined
          ? ` (only defaultActor "${redactString(adapter.defaultActor)}" is bound to adapter.browser)`
          : ' (adapter.defaultActor is not set for single-browser mode)';
      throw new BrowserError(
        'INVALID_ARGUMENT',
        `Actor "${redactString(actor)}" is not registered${boundNote}; configure \`actors\`, \`actorPool\`, or \`actorResolver\` for multi-actor traces.`,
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

function resolveActionHandler(adapter: UnverifiedTraceReplayAdapter, action: string): TraceActionHandler {
  if (typeof adapter.actions === 'function') return adapter.actions;
  const handler = ownValue(adapter.actions, action);
  if (typeof handler !== 'function') {
    throw new BrowserError('INVALID_ARGUMENT', `No action handler registered for "${redactString(action)}".`);
  }
  return handler;
}

function resolveEnvironmentHandler(adapter: UnverifiedTraceReplayAdapter, action: string): TraceEnvironmentHandler {
  if (typeof adapter.environment === 'function') return adapter.environment;
  const handler = ownValue(adapter.environment, action);
  if (typeof handler !== 'function') {
    throw new BrowserError('INVALID_ARGUMENT', `No environment handler registered for "${redactString(action)}".`);
  }
  return handler;
}

function resolveFaultHandler(adapter: UnverifiedTraceReplayAdapter, fault: TraceFaultItem): TraceFaultHandler {
  if (typeof adapter.faults === 'function') return adapter.faults;
  const key = faultLookupKey(fault);
  const handler = key !== undefined ? ownValue(adapter.faults, key) : undefined;
  if (typeof handler === 'function') return handler;
  throw new BrowserError(
    'INVALID_ARGUMENT',
    `No fault handler registered for fault${key ? ` "${redactString(key)}"` : ''}.`,
  );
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
  options?: TraceReplayOptions,
): Promise<TraceReplayResult>;
export async function replayTrace(
  traceInput: Trace | unknown,
  adapter: UnverifiedTraceReplayAdapter,
  options: TraceReplayOptions & { readonly allowUnverifiedReplay: true },
): Promise<TraceReplayResult>;
export async function replayTrace(
  traceInput: Trace | unknown,
  adapter: TraceReplayAdapter | UnverifiedTraceReplayAdapter,
  options: TraceReplayOptions = {},
): Promise<TraceReplayResult> {
  if (!adapter || typeof adapter !== 'object') {
    throw new BrowserError('INVALID_ARGUMENT', 'replayTrace requires an adapter object.');
  }
  const hasObserve = typeof adapter.observe === 'function';
  const hasVerify = typeof adapter.verify === 'function';
  if (adapter.observe !== undefined && !hasObserve) {
    throw new BrowserError('INVALID_ARGUMENT', 'replayTrace adapter.observe must be a function.');
  }
  if (adapter.verify !== undefined && !hasVerify) {
    throw new BrowserError('INVALID_ARGUMENT', 'replayTrace adapter.verify must be a function.');
  }
  const allowUnverifiedReplay = options.allowUnverifiedReplay === true;
  if (!hasObserve && !hasVerify && !allowUnverifiedReplay) {
    throw new BrowserError(
      'INVALID_ARGUMENT',
      'replayTrace requires at least one deterministic oracle (`adapter.observe` or `adapter.verify`), or set `options.allowUnverifiedReplay: true` to opt out explicitly.',
    );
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
            allowUnverifiedReplay,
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
          allowUnverifiedReplay,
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
