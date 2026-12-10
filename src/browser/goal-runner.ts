import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ConsoleMessage, Page, Response } from 'playwright-core';
import type { DecisionEngine } from '../decision.js';
import type { DesignAuditOptions, DesignAuditResult } from '../design-audit.js';
import { BrowserError } from '../errors.js';
import type { NativeBrowser } from '../native.js';
import { nativeSchemas, parseNative } from '../native-schemas.js';
import {
  capture,
  captureComboboxChoice,
  captureRegions,
  publicURL,
  validateScopeSyntax,
  type Captured,
} from '../observation.js';
import { runGoal, type PendingCommitState, type RunSeed } from '../runner.js';
import type { BlockedPolicyEvent } from '../safety-policy.js';
import type { ScreenJudgeRequest, ScreenJudgeResult } from '../screen-judge.js';
import {
  attemptTrajectoryReplay,
  buildReplayedRunResult,
  extractTrajectory,
  trajectoryKeyFor,
} from '../trajectory.js';
import type {
  ActionPlan,
  ActResult,
  BrowserOptions,
  NetworkExpectation,
  OperationOptions,
  ResumeOptions,
  RunAssertion,
  RunOptions,
  RunResult,
  SemanticCompareOptions,
  SemanticComparisonRequest,
  SemanticComparisonResult,
} from '../types.js';
import {
  MAX_CONTINUATIONS,
  isRefScope,
  mergeRunValues,
  observationOptions,
  pageOrigin,
  remainingTime,
  unknownNonCommit,
  viewKeys,
  type CarriedState,
  type ContinuationState,
  type GoalExecution,
  type Operation,
  type ResolvedTrajectoryConfig,
  type View,
} from './shared.js';

export interface GoalRunnerHost {
  page: () => Page;
  options: BrowserOptions;
  nativeBrowser: NativeBrowser;
  continuations: Map<string, ContinuationState>;
  continuationPages: Map<Page, () => void>;
  blockedPolicyEvents: BlockedPolicyEvent[];
  view: (options: OperationOptions) => View;
  engine: () => DecisionEngine;
  invalidate: () => Promise<void>;
  resolveTrajectory: (override?: RunOptions['trajectory']) => ResolvedTrajectoryConfig | undefined;
  executeCaptured: (
    plan: ActionPlan,
    observed: Captured,
    values: Record<string, string>,
    operation: Operation,
    started: () => void,
  ) => Promise<ActResult>;
  exclusive: <T>(options: OperationOptions, fn: (operation: Operation) => Promise<T>, command?: string) => Promise<T>;
  assertSemanticBatch: (
    requests: SemanticComparisonRequest[],
    options: SemanticCompareOptions,
  ) => Promise<SemanticComparisonResult[]>;
  designAudit: (options: OperationOptions & DesignAuditOptions) => Promise<DesignAuditResult>;
  screenJudge: (request: ScreenJudgeRequest, options: OperationOptions) => Promise<ScreenJudgeResult>;
  storeContinuation: (id: string, state: ContinuationState) => void;
}

export function validateRunOptions(viewFn: (options: OperationOptions) => View, options: RunOptions): void {
  if (isRefScope(options.scope)) {
    throw new BrowserError('INVALID_ARGUMENT', 'run scope must be a CSS selector; a ref expires when the goal changes the page.');
  }
  viewFn(options);
  if (options.semanticInputs !== undefined) {
    const policy = options.semanticInputs;
    if (
      !policy ||
      typeof policy !== 'object' ||
      Array.isArray(policy) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(policy)) ||
      Object.entries(policy).some(
        ([path, threshold]) =>
          !path.startsWith('/') ||
          /~(?:[^01]|$)/.test(path) ||
          typeof threshold !== 'number' ||
          !Number.isFinite(threshold) ||
          threshold < 0 ||
          threshold > 1,
      )
    ) {
      throw new BrowserError(
        'INVALID_ARGUMENT',
        'semanticInputs maps explicit JSON Pointer input paths to confidence thresholds within [0,1].',
      );
    }
  }
  if (options.expect !== undefined) {
    const conditions = Array.isArray(options.expect) ? options.expect : [options.expect];
    if (!conditions.length || conditions.some(condition => !nativeSchemas.assert.safeParse(condition).success)) {
      throw new BrowserError('INVALID_ARGUMENT', 'expect must contain valid read-only assertions.');
    }
  }
}

export function storedRunOptions(options: RunOptions): RunOptions {
  const { signal: _signal, ...stored } = options;
  return {
    ...stored,
    ...(options.semanticInputs ? { semanticInputs: structuredClone(options.semanticInputs) } : {}),
    ...(options.values ? { values: structuredClone(options.values) } : {}),
    ...(options.expect ? { expect: structuredClone(options.expect) } : {}),
    ...(options.exclude ? { exclude: [...options.exclude] } : {}),
  };
}

export function releaseContinuationPages(
  continuations: Map<string, ContinuationState>,
  continuationPages: Map<Page, () => void>,
  all = false,
): void {
  const live = new Set(all ? [] : [...continuations.values()].map(entry => entry.page));
  for (const [page, onClose] of continuationPages) {
    if (!live.has(page)) {
      page.off('close', onClose);
      continuationPages.delete(page);
    }
  }
}

function dropContinuation(host: GoalRunnerHost, id: string): void {
  host.continuations.delete(id);
  releaseContinuationPages(host.continuations, host.continuationPages);
}

export function storeContinuation(
  continuations: Map<string, ContinuationState>,
  continuationPages: Map<Page, () => void>,
  id: string,
  state: ContinuationState,
): void {
  continuations.delete(id);
  continuations.set(id, state);
  for (const oldest of continuations.keys()) {
    if (continuations.size <= MAX_CONTINUATIONS) break;
    continuations.delete(oldest);
  }
  if (!continuationPages.has(state.page) && !state.page.isClosed()) {
    const page = state.page;
    const onClose = () => {
      for (const [key, entry] of continuations) {
        if (entry.page === page) continuations.delete(key);
      }
      releaseContinuationPages(continuations, continuationPages);
    };
    page.once('close', onClose);
    continuationPages.set(page, onClose);
  }
  releaseContinuationPages(continuations, continuationPages);
}

function attachContinuation(
  host: GoalRunnerHost,
  execution: GoalExecution,
  instruction: string,
  options: RunOptions,
  existingId?: string,
): RunResult {
  const { result, error, pendingUnknown, verifiedActionKeys, carried, resolutions } = execution;
  const finish = (value: RunResult): RunResult => {
    if (error) {
      error.partial = value;
      throw error;
    }
    return value;
  };
  if (result.status === 'complete' || result.status === 'healed' || host.page().isClosed()) {
    if (existingId) dropContinuation(host, existingId);
    return finish(result);
  }
  const checkpoints = result.checkpoints ?? [];
  const resumableMissing = (checkpoints.length > 0 || !!carried) && !unknownNonCommit(result);
  const resumableUnknown = !!pendingUnknown;
  if (!resumableMissing && !resumableUnknown) {
    if (existingId) dropContinuation(host, existingId);
    return finish(result);
  }
  const id = existingId ?? randomUUID();
  host.storeContinuation(id, {
    ...(resolutions ? { resolutions: structuredClone(resolutions) } : {}),
    ...(carried ? { carried: structuredClone(carried) } : {}),
    page: host.page(),
    origin: pageOrigin(host.page()),
    instruction,
    options: storedRunOptions(options),
    checkpoints: structuredClone(checkpoints),
    checkpointedInputs: [...new Set(checkpoints.flatMap(checkpoint => checkpoint.inputPaths))],
    ...(pendingUnknown ? { pendingUnknown: structuredClone(pendingUnknown) } : {}),
    ...(verifiedActionKeys ? { verifiedActionKeys: [...verifiedActionKeys] } : {}),
  });
  return finish({
    ...result,
    continuation: { id, reason: result.reason, ...(pendingUnknown ? { pendingEffect: 'commit' as const } : {}) },
  });
}

async function executeGoalOp(
  host: GoalRunnerHost,
  operation: Operation,
  instruction: string,
  options: RunOptions,
  seed: RunSeed = {},
): Promise<GoalExecution> {
  const view = host.view(options);
  const observation = observationOptions(view);
  await host.invalidate();
  let pendingUnknown: PendingCommitState | undefined = seed.pendingUnknown;
  const verifiedActionKeys = new Set(seed.verifiedActionKeys ?? []);
  let carriedInputs: string[] = [];
  let resolutions = structuredClone(seed.resolutions ?? []);
  const startURL = host.page().url();
  const traj = host.resolveTrajectory(options.trajectory);
  const trajStore = traj?.store;
  const trajNormalize = traj?.normalize;
  const trajRecord = traj?.record ?? true;
  const trajRepairEngine = traj?.repairEngine;
  const trajMinRepairConfidence = traj?.minRepairConfidence;
  const trajKey =
    trajStore && !seed.pendingUnknown && !seed.checkpoints?.length
      ? trajectoryKeyFor(instruction, startURL, options, trajNormalize)
      : undefined;
  const hostBase = {
    page: () => host.page(),
    capture: () =>
      capture(host.page(), {
        ...observation,
        scope: options.scope,
        signal: operation.signal,
        deadline: operation.deadline,
      }),
    operation: () => ({ signal: operation.signal, timeoutMs: remainingTime(operation) }),
    perform: (plan: ActionPlan, observed: Captured, values: Record<string, string>, started: () => void) =>
      host.executeCaptured(plan, observed, values, operation, started),
    assert: async (condition: RunAssertion) => {
      const command = parseNative({ ...condition, command: 'assert' });
      if (
        host.options.allowCommand &&
        (await host.options.allowCommand(command, { signal: operation.signal, timeoutMs: remainingTime(operation) })) !== true
      ) {
        throw new BrowserError('ACTION_DENIED', 'The caller policy denied the assertion.');
      }
      await host.nativeBrowser.execute(command, { signal: operation.signal, timeoutMs: remainingTime(operation) });
    },
  };
  let replayedSteps: ActResult[] = [];
  let replayedAppliedInputs: string[] = [];
  let result: RunResult | undefined;
  let failure: BrowserError | undefined;
  const hasDeterministicOracle = Boolean(options.until || options.expect);
  if (trajStore && trajKey && hasDeterministicOracle) {
    const saved = await trajStore.get(trajKey);
    if (saved && saved.steps.length) {
      const replayStart = performance.now();
      const attempt = await attemptTrajectoryReplay(
        hostBase,
        saved,
        instruction,
        options,
        trajNormalize,
        trajRepairEngine ? { engine: trajRepairEngine, minConfidence: trajMinRepairConfidence } : undefined,
      );
      const replayMs = performance.now() - replayStart;
      replayedSteps = attempt.steps;
      replayedAppliedInputs = attempt.appliedInputPaths;
      if (attempt.status === 'verified') {
        result = buildReplayedRunResult(
          trajKey,
          attempt.steps,
          options,
          attempt.verification,
          attempt.appliedInputPaths,
          replayMs,
          attempt.repairedSteps,
          attempt.repairUsage,
          attempt.heals,
        );
        if (attempt.repairedSteps > 0 && trajRecord && attempt.steps.length) {
          await trajStore.set(trajKey, extractTrajectory(trajKey, instruction, startURL, attempt.steps, trajNormalize));
        }
      }
    }
  }
  if (!result) {
    const effectiveSeed: RunSeed = replayedAppliedInputs.length
      ? { ...seed, carriedInputs: [...new Set([...(seed.carriedInputs ?? []), ...replayedAppliedInputs])] }
      : seed;
    try {
      result = await runGoal(
        {
          ...hostBase,
          regions: () => captureRegions(host.page()),
          captureRegion: ref =>
            capture(host.page(), {
              ...observation,
              selection: { frame: ref.frame, roots: [ref.handle] },
              signal: operation.signal,
            }),
          captureChoice: (ref, value, anchor) =>
            captureComboboxChoice(
              host.page(),
              ref,
              value,
              view,
              {
                signal: operation.signal,
                timeoutMs: Math.min(remainingTime(operation), options.settleTimeoutMs ?? 2000),
              },
              anchor,
            ),
          engine: () => host.engine(),
          rememberPendingCommit: state => {
            pendingUnknown = state;
          },
          rememberCarriedInputs: paths => {
            carriedInputs = paths;
          },
          rememberResolutions: resolved => {
            resolutions = resolved;
          },
          rememberCheckpointAction: key => {
            verifiedActionKeys.add(key);
            pendingUnknown = undefined;
          },
          candidateLimit: view.maxCandidates,
        },
        instruction,
        options,
        effectiveSeed,
      );
    } catch (error) {
      if (!(error instanceof BrowserError) || !error.partial) throw error;
      result = error.partial;
      failure = error;
    }
    if (trajStore && trajKey) {
      const fallbackSteps = result.steps.length;
      if (replayedSteps.length) result = { ...result, steps: [...replayedSteps, ...result.steps] };
      result = { ...result, replay: { hit: false, replayedSteps: replayedSteps.length, fallbackSteps, key: trajKey } };
      if (!failure && result.status === 'complete' && trajRecord && result.steps.length) {
        await trajStore.set(trajKey, extractTrajectory(trajKey, instruction, startURL, result.steps, trajNormalize));
      }
    }
  }
  let carried: CarriedState | undefined;
  if (
    carriedInputs.length &&
    !pendingUnknown &&
    result.status !== 'complete' &&
    !unknownNonCommit(result) &&
    !host.page().isClosed()
  ) {
    try {
      const observed = await capture(host.page(), { ...observation, scope: options.scope });
      try {
        carried = { inputPaths: carriedInputs, context: JSON.stringify([observed.rawURL, observed.changeKeys]) };
      } finally {
        await observed.dispose();
      }
    } catch {
      carried = undefined;
    }
  }
  return {
    result,
    ...(resolutions.length ? { resolutions } : {}),
    ...(failure ? { error: failure } : {}),
    ...(pendingUnknown ? { pendingUnknown } : {}),
    ...(carried ? { carried } : {}),
    ...(verifiedActionKeys.size ? { verifiedActionKeys: [...verifiedActionKeys] } : {}),
  };
}

export async function runGoalOp(host: GoalRunnerHost, instruction: string, options: RunOptions): Promise<RunResult> {
  validateRunOptions(host.view, options);
  const networkSpecs: NetworkExpectation[] = options.expectNetwork
    ? Array.isArray(options.expectNetwork)
      ? options.expectNetwork
      : [options.expectNetwork]
    : [];
  const matchedNetwork: { method: string; url: string; status: number }[] = [];
  const matchedSpecIndexes = new Set<number>();
  const onResponse = (response: Response) => {
    const method = response.request().method().toUpperCase();
    const url = response.url();
    const status = response.status();
    for (let i = 0; i < networkSpecs.length; i++) {
      if (matchedSpecIndexes.has(i)) continue;
      const spec = networkSpecs[i]!;
      if (spec.method && spec.method.toUpperCase() !== method) continue;
      const urlOk = typeof spec.url === 'string' ? url.includes(spec.url) : spec.url.test(url);
      if (!urlOk) continue;
      const statusOk =
        typeof spec.status === 'number'
          ? status === spec.status
          : spec.status
            ? status >= spec.status.min && status <= spec.status.max
            : status >= 200 && status < 300;
      if (statusOk) {
        matchedSpecIndexes.add(i);
        matchedNetwork.push({ method, url: publicURL(url), status });
      }
    }
  };
  const consoleErrors: string[] = [];
  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return;
    const text = msg.text().trim();
    if (text && !consoleErrors.includes(text) && consoleErrors.length < 20) consoleErrors.push(text);
  };
  const originalUntil = options.until;
  const effectiveOptions: RunOptions = {
    ...storedRunOptions(options),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(networkSpecs.length
      ? {
          until: async (p, op) => {
            if (matchedSpecIndexes.size < networkSpecs.length) return false;
            return originalUntil ? (await originalUntil(p, op)) === true : true;
          },
        }
      : {}),
  };
  if (networkSpecs.length) host.page().on('response', onResponse);
  host.page().on('console', onConsole);
  let result: RunResult;
  try {
    result = await host.exclusive(
      { ...effectiveOptions, timeoutMs: effectiveOptions.timeoutMs ?? host.options.timeoutMs ?? 60_000 },
      async operation => {
        await validateScopeSyntax(host.page(), effectiveOptions.scope);
        return attachContinuation(
          host,
          await executeGoalOp(host, operation, instruction, effectiveOptions),
          instruction,
          effectiveOptions,
        );
      },
    );
  } finally {
    if (networkSpecs.length) host.page().off('response', onResponse);
    host.page().off('console', onConsole);
  }
  if (networkSpecs.length && matchedNetwork.length) result.matchedNetwork = matchedNetwork;
  if ((options.captureConsoleErrors || result.status !== 'complete') && consoleErrors.length) {
    result.consoleErrors = consoleErrors;
  }
  const succeeded = result.status === 'complete' || result.status === 'healed';
  if (host.blockedPolicyEvents.length) result.blockedPolicyEvents = [...host.blockedPolicyEvents];
  if (succeeded && options.postAudit?.length) {
    result.audit = await host.assertSemanticBatch(options.postAudit, {
      signal: options.signal,
      scope: options.scope,
      timeoutMs: options.timeoutMs,
    });
  }
  if (succeeded && options.postAuditPreset) {
    result.designAudit = await host.designAudit({
      preset: options.postAuditPreset,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  }
  if (succeeded && options.postJudge) {
    const { requireAllPass, ...judgeReq } = options.postJudge;
    result.judge = await host.screenJudge(judgeReq, { signal: options.signal, timeoutMs: options.timeoutMs });
    if (requireAllPass && !result.judge.passed) {
      throw new BrowserError(
        'ASSERTION_FAILED',
        `Post-run screenJudge failed (${result.judge.failed.length}/${Object.keys(result.judge.items).length} items failed: ${result.judge.failed.join(', ')}).`,
      );
    }
  }
  return result;
}

export async function resumeGoalOp(
  host: GoalRunnerHost,
  continuationId: string,
  options: ResumeOptions,
): Promise<RunResult> {
  if (!continuationId.trim()) throw new BrowserError('INVALID_ARGUMENT', 'A continuation ID is required.');
  if (isRefScope(options.scope)) {
    throw new BrowserError('INVALID_ARGUMENT', 'resume scope must be a CSS selector; a ref expires when the goal changes the page.');
  }
  const state = host.continuations.get(continuationId);
  if (state?.page.isClosed()) dropContinuation(host, continuationId);
  if (!state || state.page.isClosed()) {
    throw new BrowserError('CONTINUATION_NOT_FOUND', 'This continuation is expired, completed, or belongs to another browser session.');
  }
  if (host.page() !== state.page || pageOrigin(host.page()) !== state.origin) {
    throw new BrowserError('CONTINUATION_CONTEXT_CHANGED', 'Resume must use the original Page and origin.');
  }
  if (options.scope !== undefined && options.scope !== state.options.scope) {
    throw new BrowserError('CONTINUATION_CONFLICT', 'Resume cannot change the original observation scope.');
  }
  if (viewKeys.some(key => options[key] !== undefined && !isDeepStrictEqual(options[key], state.options[key]))) {
    throw new BrowserError('CONTINUATION_CONFLICT', 'Resume cannot change the original observation limits or exclusions.');
  }
  const values = mergeRunValues(state.options.values ?? {}, options.values ?? {});
  const runOptions: RunOptions = {
    ...state.options,
    values,
    ...(options.scope !== undefined ? { scope: options.scope } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  return host.exclusive(
    { ...options, timeoutMs: options.timeoutMs ?? state.options.timeoutMs ?? host.options.timeoutMs ?? 60_000 },
    async operation => {
      await validateScopeSyntax(host.page(), runOptions.scope);
      if (state.carried) {
        const observed = await capture(host.page(), {
          ...observationOptions(host.view(state.options)),
          scope: state.options.scope,
          signal: operation.signal,
          deadline: operation.deadline,
        });
        try {
          if (state.carried.context !== JSON.stringify([observed.rawURL, observed.changeKeys])) {
            throw new BrowserError('CONTINUATION_CONTEXT_CHANGED', 'The paused wizard view changed; carried input cannot be reused.');
          }
        } finally {
          await observed.dispose();
        }
      }
      return attachContinuation(
        host,
        await executeGoalOp(host, operation, state.instruction, runOptions, {
          resolutions: state.resolutions,
          checkpoints: state.checkpoints,
          checkpointedInputs: state.checkpointedInputs,
          carriedInputs: state.carried?.inputPaths,
          pendingUnknown: state.pendingUnknown,
          verifiedActionKeys: state.verifiedActionKeys,
        }),
        state.instruction,
        runOptions,
        continuationId,
      );
    },
  );
}
