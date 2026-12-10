import { isDeepStrictEqual } from 'node:util';
import type { Page } from 'playwright-core';
import { CachedDecisionEngine, JsonFileDecisionCache, type CacheNormalizeOptions } from '../cache-key.js';
import type { DecisionEngine, DecisionJson } from '../decision.js';
import { BrowserError, browserError, diagnostic, obscuredTarget } from '../errors.js';
import { flattenInputs } from '../bindings.js';
import type { Captured } from '../observation.js';
import type { PendingCommitState, ResolvedInput } from '../runner.js';
import { SqliteDecisionCache, SqliteTrajectoryStore, isSqlitePath } from '../sqlite-store.js';
import { JsonFileTrajectoryStore, type TrajectoryStore } from '../trajectory.js';
import type { ActionPlan, BrowserOptions, GoalCheckpoint, OperationOptions, RunOptions, RunResult, RunValue } from '../types.js';

export interface Operation {
  signal: AbortSignal;
  budget: AbortSignal;
  deadline: number;
  timeoutMs: number;
  effect?: boolean;
}

export interface Pending {
  plan: ActionPlan;
  captured: Captured;
  values: Record<string, string>;
}

export interface CarriedState {
  inputPaths: string[];
  context: string;
}

export interface ContinuationState {
  resolutions?: ResolvedInput[];
  carried?: CarriedState;
  page: Page;
  origin: string;
  instruction: string;
  options: RunOptions;
  checkpoints: GoalCheckpoint[];
  checkpointedInputs: string[];
  pendingUnknown?: PendingCommitState;
  verifiedActionKeys?: string[];
}

export interface GoalExecution {
  resolutions?: ResolvedInput[];
  carried?: CarriedState;
  result: RunResult;
  error?: BrowserError;
  pendingUnknown?: PendingCommitState;
  verifiedActionKeys?: string[];
}

export interface Limits {
  maxElements: number;
  maxTexts: number;
  maxCandidates: number;
}

export interface View extends Limits {
  exclude?: string[];
}

export interface ResolvedTrajectoryConfig {
  store: TrajectoryStore;
  normalize?: CacheNormalizeOptions;
  record: boolean;
  selfHeal: boolean;
  repairEngine?: DecisionEngine;
  minRepairConfidence?: number;
}

export const SETTLE_GRACE_MS = 1_000;
export const MAX_CONTINUATIONS = 32;
export const OBSERVATION_HARD_LIMITS: Readonly<Limits> = Object.freeze({
  maxElements: 1000,
  maxTexts: 2000,
  maxCandidates: 2000,
});
export const elementRef = /^r[0-9a-f]+_e[0-9]+_[0-9]+$/;
export const viewKeys = ['maxElements', 'maxTexts', 'maxCandidates', 'exclude'] as const;

export const json = (value: object): Record<string, DecisionJson> =>
  JSON.parse(JSON.stringify(value)) as Record<string, DecisionJson>;
export const refId = (value: string): string => (value.startsWith('ref:') ? value.slice(4) : value);
export const isRefScope = (scope: string | undefined): scope is string =>
  typeof scope === 'string' && elementRef.test(refId(scope));

export function wrapDecisionCache(
  base: DecisionEngine,
  options: BrowserOptions,
  ownedStores: { close(): Promise<void> }[],
): DecisionEngine {
  const cacheFile = options.decisionCacheFile?.trim() || process.env.JEV_DECISION_CACHE_FILE?.trim();
  if (!cacheFile || base instanceof CachedDecisionEngine) return base;
  const store = isSqlitePath(cacheFile) ? new SqliteDecisionCache(cacheFile) : new JsonFileDecisionCache(cacheFile);
  if ('close' in store) ownedStores.push(store);
  return new CachedDecisionEngine(base, { store });
}

export function resolveTrajectoryConfig(
  options: BrowserOptions,
  override: RunOptions['trajectory'] | undefined,
  state: {
    getDefault: () => TrajectoryStore | undefined;
    setDefault: (store: TrajectoryStore) => void;
    ownedStores: { close(): Promise<void> }[];
    engineInstance?: DecisionEngine;
  },
): ResolvedTrajectoryConfig | undefined {
  const defaultTrajFile = options.trajectoryFile?.trim() || process.env.JEV_TRAJECTORY_FILE?.trim();
  let defaultTraj: TrajectoryStore | undefined;
  if (!override && defaultTrajFile) {
    if (!state.getDefault()) {
      const store = isSqlitePath(defaultTrajFile)
        ? new SqliteTrajectoryStore(defaultTrajFile)
        : new JsonFileTrajectoryStore(defaultTrajFile);
      if ('close' in store) state.ownedStores.push(store);
      state.setDefault(store);
    }
    defaultTraj = state.getDefault();
  }
  const trajOpt = override ?? defaultTraj;
  if (!trajOpt) return undefined;
  const cfg = 'store' in trajOpt ? trajOpt : { store: trajOpt };
  const selfHeal = cfg.selfHeal !== false;
  return {
    store: cfg.store,
    normalize: cfg.normalize,
    record: cfg.record !== false,
    selfHeal,
    repairEngine: selfHeal ? (cfg.repairEngine ?? state.engineInstance) : undefined,
    minRepairConfidence: cfg.minRepairConfidence,
  };
}

export async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise(resolve => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    void work.catch(() => undefined);
  }
}

export function settle<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const abort = () => {
      timer = setTimeout(() => reject(signal.reason), SETTLE_GRACE_MS);
    };
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    task.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    });
  });
}

export function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BrowserError('CONFIG', `${name} must be a positive integer.`);
  }
  return value;
}

export const plainObject = (value: unknown): value is Record<string, RunValue> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

export function mergeRunValues(
  base: Record<string, RunValue> = {},
  extra: Record<string, RunValue> = {},
): Record<string, RunValue> {
  const original = flattenInputs(base);
  flattenInputs(extra);
  const merge = (left: Record<string, RunValue>, right: Record<string, RunValue>): Record<string, RunValue> =>
    Object.fromEntries(
      [...new Set([...Object.keys(left), ...Object.keys(right)])].map(key => {
        if (!Object.hasOwn(right, key)) return [key, structuredClone(left[key]!)];
        const previous = Object.hasOwn(left, key) ? left[key] : undefined;
        const next = right[key]!;
        if (plainObject(previous) && !plainObject(next)) {
          throw new BrowserError('CONTINUATION_CONFLICT', 'Resume cannot replace an existing object, including an empty object.');
        }
        return [key, plainObject(previous) && plainObject(next) ? merge(previous, next) : structuredClone(next)];
      }),
    );
  const merged = merge(base, extra);
  const result = new Map(flattenInputs(merged).map(input => [input.path, input.value]));
  if (original.some(input => !result.has(input.path) || !isDeepStrictEqual(input.value, result.get(input.path)))) {
    throw new BrowserError('CONTINUATION_CONFLICT', 'Resume may add inputs, but cannot replace an existing value or its object structure.');
  }
  return merged;
}

export const tabClosed = (cause?: unknown) =>
  new BrowserError(
    'TAB_CLOSED',
    'The selected tab was closed. List tabs and choose another with `tabs` action `select` (MCP `browser_tabs`), or open one with action `new`; Jev does not switch tabs by itself.',
    cause === undefined ? {} : { cause },
  );

export const pageOrigin = (page: Page): string => new URL(page.url()).origin;

export const unknownNonCommit = (result: RunResult): boolean =>
  !!result.effects?.some(effect => effect.kind !== 'commit' && effect.status === 'unknown');

export function remainingTime(operation: Operation): number {
  operation.signal.throwIfAborted();
  return Math.max(1, Math.ceil(operation.deadline - performance.now()));
}

export function buildView(baseLimits: Limits, options: OperationOptions): View {
  const limits = { ...baseLimits };
  for (const key of ['maxElements', 'maxTexts', 'maxCandidates'] as const) {
    const value: unknown = options[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new BrowserError('INVALID_ARGUMENT', `${key} must be a positive integer.`);
    }
    limits[key] = Math.min(value, OBSERVATION_HARD_LIMITS[key]);
  }
  const exclude: unknown = options.exclude;
  if (exclude !== undefined && (!Array.isArray(exclude) || exclude.length > 64 || exclude.some(selector => typeof selector !== 'string' || !selector.trim()))) {
    throw new BrowserError('INVALID_ARGUMENT', 'exclude must be an array of at most 64 nonempty CSS selectors.');
  }
  return { ...limits, ...(exclude?.length ? { exclude: [...(exclude as string[])] } : {}) };
}

export function observationOptions(view: View): { maxElements: number; maxTexts: number; exclude?: string[] } {
  return { maxElements: view.maxElements, maxTexts: view.maxTexts, ...(view.exclude ? { exclude: view.exclude } : {}) };
}

export function classifyFailure(
  error: unknown,
  operation: Operation,
  lifetimeReason: unknown,
  pageIsClosed: boolean,
): BrowserError {
  const { signal, budget } = operation;
  const effect = operation.effect === true;
  const closed = signal.aborted && signal.reason === lifetimeReason;
  const timedOut = signal.aborted
    ? !closed && (signal.reason as Error | undefined)?.name === 'TimeoutError'
    : error instanceof Error && error.name === 'TimeoutError';
  let specific: BrowserError | undefined;
  if (!closed && !(error instanceof BrowserError) && pageIsClosed) specific = tabClosed(error);
  else if (error instanceof BrowserError) specific = error.code === 'CANCELLED' && timedOut ? undefined : error;
  else if (timedOut) specific = obscuredTarget(error);
  else if (!signal.aborted) {
    const mapped = browserError(error);
    specific = mapped.code === 'CANCELLED' ? undefined : mapped;
  }
  if (specific) {
    if (effect) specific.retryable = false;
    return specific;
  }
  const note = effect
    ? ' An action had started and may have changed the page; inspect state before trying again.'
    : ' No browser action was started.';
  const line = error === signal.reason ? undefined : diagnostic(error);
  const cause = line ? ` Cause: ${line}` : '';
  const mapped = !timedOut
    ? new BrowserError('CANCELLED', `${closed ? 'The browser session closed during the operation.' : 'The caller cancelled the operation.'}${note}`, { cause: error })
    : new BrowserError(
        'TIMEOUT',
        `${!signal.aborted || signal.reason === budget.reason ? `The operation exceeded its ${operation.timeoutMs} ms timeout.` : "The caller's timeout signal ended the operation."}${note}${cause}`,
        { cause: error, retryable: !effect },
      );
  if (error instanceof BrowserError) {
    if (error.partial) mapped.partial = error.partial;
    if (error.semantic) mapped.semantic = error.semantic;
  }
  return mapped;
}
