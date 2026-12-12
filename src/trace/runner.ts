import type { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import { redactString } from '../redact.js';
import {
  type CompletedTraceStep,
  formatTraceFailure,
  sanitizeFailure,
  type TraceReplayFailure,
} from './diagnostics.js';
import {
  enrichCancellationError,
  errorMessage,
  isCancelledError,
  makeFailure,
  resolveActionHandler,
  resolveBrowserForStep,
  resolveEnvironmentHandler,
  resolveFaultHandler,
  runDeterministicOracle,
  safePageUrl,
  snapshotActors,
} from './execution.js';
import { createFaultScope } from './fault-scope.js';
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
  const startedAt = Date.now();
  const completedSteps: CompletedTraceStep[] = [];
  const faultScope = createFaultScope();
  const signal = options.signal;

  let primaryFailure: TraceReplayFailure | undefined;
  let pendingCancellation: BrowserError | undefined;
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
        if (isCancelledError(error)) throw error;
        primaryFailure = makeFailure('init', null, undefined, adapter.defaultActor, `Setup failed: ${errorMessage(error)}`, adapter.browser, snapshotActors(adapter), completedSteps);
      }
    }

    if (!primaryFailure) {
      checkAborted();
      let initBrowser: JevBrowser | undefined;
      try {
        initBrowser = await resolveBrowserForStep(adapter, adapter.defaultActor, undefined, false);
      } catch (error) {
        if (isCancelledError(error)) throw error;
        primaryFailure = makeFailure('init', null, undefined, adapter.defaultActor, `Init actor resolution failed: ${errorMessage(error)}`, adapter.browser, snapshotActors(adapter), completedSteps);
      }
      if (!primaryFailure) {
        checkAborted();
        primaryFailure = await runDeterministicOracle({
          adapter, trace, phase: 'init', stepIndex: null, actor: adapter.defaultActor,
          expectedState: trace.init, browser: initBrowser, actors: snapshotActors(adapter), completedSteps, signal,
        });
        if (!primaryFailure) checkAborted();
      }
    }

    if (!primaryFailure) {
      const faults = normalizeTraceFaults(trace.fault);
      if (faults.length > 0) {
        let faultBrowser: JevBrowser | undefined;
        try {
          faultBrowser = await resolveBrowserForStep(adapter, adapter.defaultActor, undefined, false);
        } catch (error) {
          if (isCancelledError(error)) throw error;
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
              if (isCancelledError(error)) throw error;
              primaryFailure = makeFailure('fault', null, undefined, adapter.defaultActor, `Fault injection failed: ${errorMessage(error)}`, faultBrowser, snapshotActors(adapter), completedSteps);
              break;
            }
            checkAborted();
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
          if (isCancelledError(error)) throw error;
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

        checkAborted();

        const oracleFailure = await runDeterministicOracle({
          adapter, trace, phase: 'step', stepIndex: i, step, actor,
          expectedState: step.state, browser: stepBrowser, actors: snapshotActors(adapter), completedSteps, signal,
        });
        if (oracleFailure) {
          primaryFailure = oracleFailure;
          break;
        }

        checkAborted();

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

    if (!primaryFailure) checkAborted();
  } catch (error) {
    if (isCancelledError(error)) {
      pendingCancellation = error;
    } else {
      throw error;
    }
  } finally {
    const cleanupResult = await faultScope.dispose();
    cleanupCount = cleanupResult.total;
    cleanupErrors = cleanupResult.errors.map(err => redactString(err.message));
  }

  if (pendingCancellation) {
    throw enrichCancellationError(pendingCancellation, cleanupErrors, cleanupCount);
  }

  if (cleanupErrors.length > 0) {
    if (!primaryFailure) {
      primaryFailure = makeFailure(
        'cleanup', null, undefined, adapter.defaultActor,
        `Fault cleanup failed: ${cleanupErrors.join('; ')}`,
        adapter.browser, snapshotActors(adapter), completedSteps,
        cleanupErrors,
      );
    } else {
      primaryFailure = sanitizeFailure({
        ...primaryFailure,
        cleanupErrors,
      });
    }
  }

  if (primaryFailure) {
    const formattedFailure = formatTraceFailure(primaryFailure);
    const durationMs = Date.now() - startedAt;
    const redactedCleanupErrors = primaryFailure.cleanupErrors;
    const failedResult: TraceReplayFailed = {
      ok: false,
      failure: primaryFailure,
      formattedFailure,
      completedSteps,
      stepCount: trace.steps.length,
      durationMs,
      cleanupCount,
      ...(redactedCleanupErrors && redactedCleanupErrors.length > 0 ? { cleanupErrors: redactedCleanupErrors } : {}),
    };
    if (options.throwOnFailure) {
      const code = primaryFailure.phase === 'oracle' ? 'ASSERTION_FAILED' : 'ACTION_FAILED';
      const err = new BrowserError(code, formattedFailure);
      err.details = {
        failure: primaryFailure,
        ...(redactedCleanupErrors && redactedCleanupErrors.length > 0 ? { cleanupErrors: redactedCleanupErrors } : {}),
      };
      throw err;
    }
    return failedResult;
  }

  if (signal?.aborted) {
    throw enrichCancellationError(
      new BrowserError('CANCELLED', 'Trace replay was cancelled.'),
      cleanupErrors,
      cleanupCount,
    );
  }

  return {
    ok: true,
    completedSteps,
    stepCount: trace.steps.length,
    durationMs: Date.now() - startedAt,
    cleanupCount,
  };
}
