import { BrowserError } from '../errors.js';
import { redactString } from '../redact.js';
import type { OperationContext } from '../types.js';
import { TraceFaultScope } from './fault-scope.js';
import { runOracleChecks } from './oracles.js';
import type {
  FaultCleanupResult,
  OracleCheck,
  OracleOutcome,
  ResolvedTraceActor,
  Trace,
  TraceActorBinding,
  TraceFailureReason,
  TraceMismatchDiagnostic,
  TraceOracleHookContext,
  TraceReplayOptions,
  TraceReplayResult,
  TraceStep,
  TraceStepHandler,
  TraceStepHandlerMap,
  TraceStepResult,
} from './types.js';
import { validateOracleCheck, validateTrace } from './validate.js';

const DEFAULT_TRACE_TIMEOUT_MS = 60_000;
const DEFAULT_STEP_TIMEOUT_MS = 15_000;
const DEFAULT_ORACLE_TIMEOUT_MS = 5_000;

function positiveMs(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new BrowserError('INVALID_ARGUMENT', `${label} must be a positive finite number.`);
  }
  return Math.round(value);
}

function resolveActors<Init, Param, Fault>(
  options: TraceReplayOptions<Init, Param, Fault>,
): { actors: Record<string, ResolvedTraceActor>; defaultActor: ResolvedTraceActor } {
  const actors: Record<string, ResolvedTraceActor> = {};

  const bind = (name: string, binding: TraceActorBinding): ResolvedTraceActor => {
    const page = binding.page ?? binding.browser?.page;
    if (!page) {
      throw new BrowserError('INVALID_ARGUMENT', `Actor "${name}" must provide a JevBrowser or Playwright Page.`);
    }
    const context = options.context ?? page.context();
    return {
      name,
      ...(binding.browser ? { browser: binding.browser } : {}),
      page,
      context,
    };
  };

  if (options.actors) {
    const entries = Object.entries(options.actors);
    if (entries.length === 0) {
      throw new BrowserError('INVALID_ARGUMENT', 'options.actors must define at least one actor.');
    }
    for (const [name, binding] of entries) {
      if (!name.trim()) throw new BrowserError('INVALID_ARGUMENT', 'Actor names must be non-empty strings.');
      actors[name] = bind(name, binding);
    }
  } else if (options.browser || options.page) {
    const name = options.defaultActor ?? 'default';
    actors[name] = bind(name, { browser: options.browser, page: options.page });
  } else {
    throw new BrowserError('INVALID_ARGUMENT', 'Replay requires options.browser, options.page, or options.actors.');
  }

  const actorNames = Object.keys(actors);
  const defaultName = options.defaultActor ?? (actors.default ? 'default' : actorNames[0]!);
  const defaultActor = actors[defaultName];
  if (!defaultActor) {
    throw new BrowserError('INVALID_ARGUMENT', `defaultActor "${defaultName}" was not found in options.actors.`);
  }
  return { actors, defaultActor };
}

function resolveStepHandler<Init, Param, Fault>(
  handlers: TraceStepHandlerMap<Init, Param, Fault> | undefined,
  step: TraceStep<Param>,
  stepIndex: number,
): TraceStepHandler<Init, Param, Fault> {
  if (!handlers) {
    throw new BrowserError(
      'INVALID_ARGUMENT',
      `No ${step.kind} handler configured for trace step[${stepIndex}] ("${step.action}").`,
    );
  }
  if (typeof handlers === 'function') return handlers;
  const handler = handlers[step.action];
  if (typeof handler !== 'function') {
    throw new BrowserError(
      'INVALID_ARGUMENT',
      `No ${step.kind} handler registered for "${step.action}" at trace step[${stepIndex}].`,
    );
  }
  return handler;
}

function validateHandlers<Init, Param, Fault>(
  trace: Trace<Init, Param, Fault>,
  options: TraceReplayOptions<Init, Param, Fault>,
): void {
  if (typeof options.actions !== 'function' && (typeof options.actions !== 'object' || options.actions === null)) {
    throw new BrowserError('INVALID_ARGUMENT', 'options.actions must be a handler function or action handler map.');
  }
  if (trace.fault !== undefined && typeof options.onFault !== 'function') {
    throw new BrowserError('INVALID_ARGUMENT', 'Trace declares a "fault" payload, so options.onFault is required.');
  }
  for (let i = 0; i < trace.steps.length; i += 1) {
    const step = trace.steps[i]!;
    if (step.kind === 'action') {
      resolveStepHandler(options.actions, step, i);
    } else {
      resolveStepHandler(options.environments, step, i);
    }
  }
}

async function resolveOraclesForPhase<Init, Param, Fault>(
  provider: TraceReplayOptions<Init, Param, Fault>['oracles'],
  ctx: TraceOracleHookContext<Init, Param, Fault>,
): Promise<OracleCheck[]> {
  if (!provider) return [];
  const raw = typeof provider === 'function' ? await provider(ctx) : provider;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((item, idx) => validateOracleCheck(item, idx));
}

function classifyFailureReason(
  fallback: TraceFailureReason,
  error: unknown,
  callerSignal: AbortSignal | undefined,
  timeoutController: AbortController,
): TraceFailureReason {
  if (callerSignal?.aborted) return 'aborted';
  if (timeoutController.signal.aborted) return 'timeout';
  if (error instanceof BrowserError && error.code === 'TIMEOUT') return 'timeout';
  if (error instanceof BrowserError && error.code === 'CANCELLED') return 'aborted';
  if (error instanceof Error && error.name === 'AbortError') return 'aborted';
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  return fallback;
}

function buildErrorDiagnostic(
  phase: 'init' | 'step',
  stepIndex: number,
  action: string,
  kind: 'init' | TraceStep['kind'],
  actor: string,
  reason: TraceFailureReason,
  error: unknown,
): TraceMismatchDiagnostic {
  const raw = error instanceof Error ? error.message : String(error);
  return {
    phase,
    stepIndex,
    action,
    kind,
    actor,
    reason,
    message: redactString(raw),
  };
}

function buildOracleFailureDiagnostic(
  phase: 'init' | 'step',
  stepIndex: number,
  action: string,
  kind: 'init' | TraceStep['kind'],
  failed: OracleOutcome,
): TraceMismatchDiagnostic {
  return {
    phase,
    stepIndex,
    action,
    kind,
    actor: failed.actor,
    reason: 'oracle-failed',
    oracleName: failed.name,
    oracleKind: failed.kind,
    message: failed.message ?? `Oracle "${failed.name}" failed.`,
    ...(failed.expected !== undefined ? { expected: failed.expected } : {}),
    ...(failed.observed !== undefined ? { observed: failed.observed } : {}),
  };
}

/**
 * Replays a plain-JSON trace against one or more real browser pages with deterministic
 * post-init/post-step oracles and guaranteed LIFO fault cleanup.
 */
export async function replayTrace<Init = unknown, Param = unknown, Fault = unknown>(
  rawTrace: Trace<Init, Param, Fault> | unknown,
  options: TraceReplayOptions<Init, Param, Fault>,
): Promise<TraceReplayResult> {
  const trace = validateTrace<Init, Param, Fault>(rawTrace);
  const { actors, defaultActor } = resolveActors(options);
  validateHandlers(trace, options);
  if (Array.isArray(options.oracles)) {
    options.oracles.forEach((check, idx) => {
      validateOracleCheck(check, idx);
    });
  }

  const traceTimeoutMs = positiveMs(options.timeoutMs, DEFAULT_TRACE_TIMEOUT_MS, 'timeoutMs');
  const stepTimeoutMs = positiveMs(options.stepTimeoutMs, DEFAULT_STEP_TIMEOUT_MS, 'stepTimeoutMs');
  const oracleTimeoutMs = positiveMs(options.oracleTimeoutMs, DEFAULT_ORACLE_TIMEOUT_MS, 'oracleTimeoutMs');

  const traceStarted = performance.now();
  const deadline = traceStarted + traceTimeoutMs;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new BrowserError('TIMEOUT', `Trace replay exceeded ${traceTimeoutMs}ms budget.`));
  }, traceTimeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutController.signal]) : timeoutController.signal;

  const remainingOp = (capMs: number): OperationContext => ({
    signal,
    timeoutMs: Math.max(1, Math.min(capMs, Math.round(deadline - performance.now()))),
  });

  const faultScope = new TraceFaultScope();
  const stepResults: TraceStepResult[] = [];
  let initResult: TraceStepResult = {
    phase: 'init',
    stepIndex: -1,
    action: 'init',
    kind: 'init',
    actor: defaultActor.name,
    status: 'passed',
    actionDurationMs: 0,
    oracleDurationMs: 0,
    totalDurationMs: 0,
    oracles: [],
  };
  let failure: TraceMismatchDiagnostic | undefined;
  let completedSteps = 0;
  let cleanup: FaultCleanupResult = {
    status: 'clean',
    total: 0,
    cleaned: 0,
    errors: [],
    durationMs: 0,
  };

  try {
    // 1. Activate trace-level fault hook before init and steps.
    if (trace.fault !== undefined && options.onFault) {
      const faultStarted = performance.now();
      try {
        signal.throwIfAborted();
        await options.onFault({
          fault: trace.fault,
          trace,
          actor: defaultActor.name,
          ...(defaultActor.browser ? { browser: defaultActor.browser } : {}),
          page: defaultActor.page,
          context: defaultActor.context,
          actors,
          faultScope,
          operation: remainingOp(stepTimeoutMs),
        });
      } catch (error) {
        const reason = classifyFailureReason('fault-error', error, options.signal, timeoutController);
        failure = buildErrorDiagnostic('init', -1, 'fault', 'init', defaultActor.name, reason, error);
        const dur = Math.max(0, Math.round(performance.now() - faultStarted));
        initResult = { ...initResult, status: 'failed', actionDurationMs: dur, totalDurationMs: dur, failure };
      }
    }

    // 2. Execute init hook and post-init deterministic oracles.
    if (!failure) {
      const initStarted = performance.now();
      let actionDurationMs = 0;
      let oracleDurationMs = 0;
      let oracles: OracleOutcome[] = [];
      try {
        signal.throwIfAborted();
        if (options.onInit) {
          await options.onInit({
            init: trace.init,
            trace,
            actor: defaultActor.name,
            ...(defaultActor.browser ? { browser: defaultActor.browser } : {}),
            page: defaultActor.page,
            context: defaultActor.context,
            actors,
            faultScope,
            operation: remainingOp(stepTimeoutMs),
          });
        }
        actionDurationMs = Math.max(0, Math.round(performance.now() - initStarted));

        const oracleStarted = performance.now();
        const checks = await resolveOraclesForPhase(options.oracles, {
          phase: 'init',
          stepIndex: -1,
          trace,
          actor: defaultActor.name,
          ...(defaultActor.browser ? { browser: defaultActor.browser } : {}),
          page: defaultActor.page,
          context: defaultActor.context,
          actors,
          operation: remainingOp(oracleTimeoutMs),
        });
        oracles = await runOracleChecks({
          checks,
          phase: 'init',
          stepIndex: -1,
          trace,
          defaultActor,
          actors,
          operation: remainingOp(oracleTimeoutMs),
          defaultTimeoutMs: oracleTimeoutMs,
        });
        oracleDurationMs = Math.max(0, Math.round(performance.now() - oracleStarted));

        const failedOracle = oracles.find(o => !o.passed);
        if (failedOracle) {
          failure = buildOracleFailureDiagnostic('init', -1, 'init', 'init', failedOracle);
        }
      } catch (error) {
        if (error instanceof BrowserError && error.code === 'INVALID_ARGUMENT') throw error;
        const reason = classifyFailureReason('init-error', error, options.signal, timeoutController);
        failure = buildErrorDiagnostic('init', -1, 'init', 'init', defaultActor.name, reason, error);
      }

      const totalDurationMs = Math.max(0, Math.round(performance.now() - initStarted));
      initResult = {
        phase: 'init',
        stepIndex: -1,
        action: 'init',
        kind: 'init',
        actor: defaultActor.name,
        status: failure ? 'failed' : 'passed',
        actionDurationMs,
        oracleDurationMs,
        totalDurationMs,
        oracles,
        ...(failure ? { failure } : {}),
      };
    }

    // 3. Execute steps in order, dispatching by step.kind and running post-step oracles.
    if (!failure) {
      for (let stepIndex = 0; stepIndex < trace.steps.length; stepIndex += 1) {
        const step = trace.steps[stepIndex]!;
        const actorName = options.resolveActor
          ? options.resolveActor(step, stepIndex, trace)
          : (step.actor ?? defaultActor.name);
        const actor = actors[actorName];
        if (!actor) {
          throw new BrowserError('INVALID_ARGUMENT', `Trace step[${stepIndex}] resolved unknown actor "${actorName}".`);
        }

        const stepStarted = performance.now();
        let actionDurationMs = 0;
        let oracleDurationMs = 0;
        let oracles: OracleOutcome[] = [];
        let stepFailure: TraceMismatchDiagnostic | undefined;

        try {
          signal.throwIfAborted();
          const handler =
            step.kind === 'action'
              ? resolveStepHandler(options.actions, step, stepIndex)
              : resolveStepHandler(options.environments, step, stepIndex);

          await handler({
            step,
            stepIndex,
            trace,
            actor: actor.name,
            ...(actor.browser ? { browser: actor.browser } : {}),
            page: actor.page,
            context: actor.context,
            actors,
            faultScope,
            operation: remainingOp(stepTimeoutMs),
          });
          actionDurationMs = Math.max(0, Math.round(performance.now() - stepStarted));

          signal.throwIfAborted();
          const oracleStarted = performance.now();
          const checks = await resolveOraclesForPhase(options.oracles, {
            phase: 'step',
            stepIndex,
            step,
            trace,
            actor: actor.name,
            ...(actor.browser ? { browser: actor.browser } : {}),
            page: actor.page,
            context: actor.context,
            actors,
            operation: remainingOp(oracleTimeoutMs),
          });
          oracles = await runOracleChecks({
            checks,
            phase: 'step',
            stepIndex,
            step,
            trace,
            defaultActor: actor,
            actors,
            operation: remainingOp(oracleTimeoutMs),
            defaultTimeoutMs: oracleTimeoutMs,
          });
          oracleDurationMs = Math.max(0, Math.round(performance.now() - oracleStarted));

          const failedOracle = oracles.find(o => !o.passed);
          if (failedOracle) {
            stepFailure = buildOracleFailureDiagnostic('step', stepIndex, step.action, step.kind, failedOracle);
          }
        } catch (error) {
          if (error instanceof BrowserError && error.code === 'INVALID_ARGUMENT') throw error;
          const fallbackReason: TraceFailureReason =
            step.kind === 'environment' ? 'environment-error' : 'action-error';
          const reason = classifyFailureReason(fallbackReason, error, options.signal, timeoutController);
          stepFailure = buildErrorDiagnostic('step', stepIndex, step.action, step.kind, actor.name, reason, error);
        }

        const totalDurationMs = Math.max(0, Math.round(performance.now() - stepStarted));
        stepResults.push({
          phase: 'step',
          stepIndex,
          action: step.action,
          kind: step.kind,
          actor: actor.name,
          status: stepFailure ? 'failed' : 'passed',
          actionDurationMs,
          oracleDurationMs,
          totalDurationMs,
          oracles,
          ...(stepFailure ? { failure: stepFailure } : {}),
        });

        if (stepFailure) {
          failure = stepFailure;
          break;
        }
        completedSteps += 1;
      }
    }
  } finally {
    clearTimeout(timer);
    cleanup = await faultScope.dispose();
  }

  return {
    status: failure ? 'failed' : 'passed',
    totalSteps: trace.steps.length,
    completedSteps,
    durationMs: Math.max(0, Math.round(performance.now() - traceStarted)),
    init: initResult,
    steps: stepResults,
    ...(failure ? { failure } : {}),
    cleanup,
  };
}
