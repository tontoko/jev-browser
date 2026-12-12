import type { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import {
  formatTraceFailure,
  type CompletedTraceStep,
  type TraceReplayFailure,
} from './diagnostics.js';
import { createFaultScope } from './fault-scope.js';
import {
  assertValidActorConfig,
  errorMessage,
  makeFailure,
  resolveActionHandler,
  resolveBrowserForStep,
  resolveEnvironmentHandler,
  resolveFaultHandler,
  runDeterministicOracle,
  safePageUrl,
  snapshotActors,
  validateOracleConfiguration,
} from './oracle.js';
import {
  faultLookupKey,
  normalizeTraceFaults,
  parseTrace,
  type Trace,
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
  TraceOracleContext,
  TraceOracleVerdict,
  TraceReplayAdapter,
  TraceReplayFailed,
  TraceReplayOptions,
  TraceReplayResult,
  TraceReplaySuccess,
  TraceSetupContext,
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
  TraceOracleContext,
  TraceOracleVerdict,
  TraceReplayAdapter,
  TraceReplayFailed,
  TraceReplayOptions,
  TraceReplayResult,
  TraceReplaySuccess,
  TraceSetupContext,
};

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
  assertValidActorConfig(trace, adapter);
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
    const oracleConfigError = validateOracleConfiguration(adapter, options);
    if (oracleConfigError) {
      primaryFailure = makeFailure('oracle', null, undefined, adapter.defaultActor, oracleConfigError, adapter.browser, snapshotActors(adapter), completedSteps);
    }

    if (!primaryFailure && adapter.setup) {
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
