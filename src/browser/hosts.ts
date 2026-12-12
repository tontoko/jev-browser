import type { ElementHandle, Page } from 'playwright-core';
import type { DecisionEngine } from '../decision.js';
import type { DesignAuditOptions, DesignAuditResult } from '../design-audit.js';
import { BrowserError } from '../errors.js';
import type { NativeBrowser } from '../native.js';
import type { NativeCommand } from '../native-schemas.js';
import { capture, verifyCapturedTarget, type Captured, type Scope } from '../observation.js';
import type { PerfAuditResult } from '../perf-audit.js';
import type { BlockedPolicyEvent } from '../safety-policy.js';
import type { ScreenController } from '../screen.js';
import type { ScreenJudgeRequest, ScreenJudgeResult } from '../screen-judge.js';
import { extractStructured } from '../structured.js';
import type { z } from 'zod';
import type {
  BrowserOptions,
  ExtractOptions,
  ExtractResult,
  OperationOptions,
  RunOptions,
  SemanticCompareOptions,
  SemanticComparisonRequest,
  SemanticComparisonResult,
  Snapshot,
} from '../types.js';
import { executeCapturedOp, type ActionExecutionHost } from './action-execution.js';
import type { GoalRunnerHost } from './goal-runner.js';
import type { ScreenOpsHost } from './screen-ops.js';
import type { SemanticOpsHost } from './semantic-ops.js';
import {
  elementRef,
  isRefScope,
  observationOptions,
  refId,
  type ContinuationState,
  type Operation,
  type Pending,
  type ResolvedTrajectoryConfig,
  type View,
} from './shared.js';

export interface PageSelectionGuard {
  assertCanSelect(page: Page): void;
  onPageCreated?(page: Page): void;
}

const pageLeases = new WeakMap<Page, object>();
const externalPages = new WeakSet<Page>();
const pageSelectionGuards = new WeakMap<object, PageSelectionGuard>();

export function setPageSelectionGuard(owner: object, guard: PageSelectionGuard | undefined): void {
  if (guard) pageSelectionGuards.set(owner, guard);
  else pageSelectionGuards.delete(owner);
}

export function assertPageSelectionAllowed(owner: object, page: Page): void {
  pageSelectionGuards.get(owner)?.assertCanSelect(page);
}

export function notifyPageCreated(owner: object, page: Page): void {
  pageSelectionGuards.get(owner)?.onPageCreated?.(page);
}

export function markExternalPage(page: Page): void {
  externalPages.add(page);
}

export function isExternalPage(page: Page): boolean {
  return externalPages.has(page);
}

export function hasPageLease(page: Page): boolean {
  return pageLeases.has(page);
}

export function assertPageLeaseOwner(page: Page, owner: object): void {
  const current = pageLeases.get(page);
  if (current && current !== owner) {
    throw new BrowserError('BUSY', 'Another core is operating this Page.');
  }
}

export function acquirePageLease(page: Page, owner: object, leasedPages: Set<Page>): void {
  pageLeases.set(page, owner);
  leasedPages.add(page);
}

export function releasePageLeases(owner: object, leasedPages: Set<Page>): void {
  for (const page of leasedPages) {
    if (pageLeases.get(page) === owner) pageLeases.delete(page);
  }
  leasedPages.clear();
}

export async function resolveNativeTarget(
  page: Page,
  snapshotCapture: Captured | undefined,
  pending: Pending | undefined,
  target: string,
  frameIndex?: number,
) {
  const id = refId(target);
  if (elementRef.test(id)) {
    const captured = snapshotCapture?.refs.has(id) ? snapshotCapture : pending?.captured;
    const ref = captured?.refs.get(id);
    if (!captured || !ref || page.url() !== captured.rawURL) {
      throw new BrowserError('STALE_TARGET', 'Snapshot reference is expired or from another page. Take a new snapshot.');
    }
    await verifyCapturedTarget(page, captured, ref);
    return ref.handle;
  }
  const frame = frameIndex === undefined ? page.mainFrame() : page.frames()[frameIndex];
  if (!frame) throw new BrowserError('INVALID_ARGUMENT', 'Frame index is not present.');
  return frame.locator(target);
}

export async function withScopedRef<T>(
  page: Page,
  snapshotCapture: Captured | undefined,
  pending: Pending | undefined,
  scope: string | undefined,
  operation: Operation,
  fn: (scope: Scope | undefined) => Promise<T>,
): Promise<T> {
  if (!isRefScope(scope)) return fn(scope);
  const id = refId(scope);
  const captured = snapshotCapture?.refs.has(id) ? snapshotCapture : pending?.captured;
  const ref = captured?.refs.get(id);
  if (!captured || !ref || page.url() !== captured.rawURL) {
    throw new BrowserError('STALE_TARGET', 'The scope ref is expired or from another page. Take a new snapshot, or locate it again.');
  }
  await verifyCapturedTarget(page, captured, ref, operation.signal);
  const handle = (await ref.handle.evaluateHandle(element => element)) as ElementHandle<Element>;
  try {
    return await fn({ frame: ref.frame, handle });
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}

export interface BrowserHostAdapterSource {
  page: () => Page;
  options: BrowserOptions;
  launchEvidence?: Record<string, unknown>;
  screenOnly: boolean;
  startedAt: string;
  nativeBrowser: NativeBrowser;
  continuations: Map<string, ContinuationState>;
  continuationPages: Map<Page, () => void>;
  blockedPolicyEvents: BlockedPolicyEvent[];
  view: (options: OperationOptions) => View;
  engine: () => DecisionEngine;
  selectPage: (page: Page) => Promise<void>;
  invalidate: () => Promise<void>;
  invalidatePlan: () => Promise<void>;
  getController: () => ScreenController | undefined;
  setController: (controller: ScreenController) => void;
  snapshotCapture: () => Captured | undefined;
  setSnapshotCapture: (captured: Captured) => void;
  getPending: () => Pending | undefined;
  setPending: (pending: Pending | undefined) => void;
  resolveTrajectory: (override?: RunOptions['trajectory']) => ResolvedTrajectoryConfig | undefined;
  exclusive: <T>(options: OperationOptions, fn: (operation: Operation) => Promise<T>, command?: string) => Promise<T>;
  scoped: <T>(scope: string | undefined, operation: Operation, fn: (scope: Scope | undefined) => Promise<T>) => Promise<T>;
  snapshot: (options: OperationOptions) => Promise<Snapshot>;
  native: (command: NativeCommand, options?: OperationOptions) => Promise<Record<string, unknown>>;
  getLastHash: () => string | undefined;
  setLastHash: (hash: string) => void;
  getPreviousPerfAudit: () => PerfAuditResult | undefined;
  setPreviousPerfAudit: (result: PerfAuditResult) => void;
  assertSemanticBatch: (requests: SemanticComparisonRequest[], options: SemanticCompareOptions) => Promise<SemanticComparisonResult[]>;
  designAudit: (options: OperationOptions & DesignAuditOptions) => Promise<DesignAuditResult>;
  screenJudge: (request: ScreenJudgeRequest, options: OperationOptions) => Promise<ScreenJudgeResult>;
  storeContinuation: (id: string, state: ContinuationState) => void;
}

export function createScreenHost(src: BrowserHostAdapterSource): ScreenOpsHost {
  return {
    page: src.page,
    options: src.options,
    launchEvidence: src.launchEvidence,
    screenOnly: src.screenOnly,
    startedAt: src.startedAt,
    nativeBrowser: src.nativeBrowser,
    engine: src.engine,
    selectPage: src.selectPage,
    invalidatePlan: src.invalidatePlan,
    getController: src.getController,
    setController: src.setController,
    exclusive: src.exclusive,
  };
}

export function createSemanticHost(src: BrowserHostAdapterSource): SemanticOpsHost {
  return {
    page: src.page,
    view: src.view,
    engine: src.engine,
    snapshotCapture: src.snapshotCapture,
    setSnapshotCapture: src.setSnapshotCapture,
    invalidate: src.invalidate,
    exclusive: src.exclusive,
    scoped: src.scoped,
  };
}

export function createActionHost(src: BrowserHostAdapterSource): ActionExecutionHost {
  return {
    page: src.page,
    options: src.options,
    nativeBrowser: src.nativeBrowser,
    view: src.view,
    engine: src.engine,
    invalidate: src.invalidate,
    setPending: src.setPending,
    getPending: src.getPending,
    resolveTrajectory: src.resolveTrajectory,
    scoped: src.scoped,
  };
}

export function createGoalHost(src: BrowserHostAdapterSource): GoalRunnerHost {
  const actionHost = createActionHost(src);
  return {
    page: src.page,
    options: src.options,
    nativeBrowser: src.nativeBrowser,
    continuations: src.continuations,
    continuationPages: src.continuationPages,
    blockedPolicyEvents: src.blockedPolicyEvents,
    view: src.view,
    engine: src.engine,
    invalidate: src.invalidate,
    resolveTrajectory: src.resolveTrajectory,
    executeCaptured: (plan, observed, values, operation, started) =>
      executeCapturedOp(actionHost, plan, observed, values, operation, started),
    exclusive: src.exclusive,
    assertSemanticBatch: src.assertSemanticBatch,
    designAudit: src.designAudit,
    screenJudge: src.screenJudge,
    storeContinuation: src.storeContinuation,
  };
}

export async function captureSnapshotOp(
  src: Pick<BrowserHostAdapterSource, 'page' | 'view' | 'exclusive' | 'scoped' | 'invalidate' | 'setSnapshotCapture'>,
  setPreviousSnapshot: (snapshot: Snapshot) => void,
  options: OperationOptions,
): Promise<Snapshot> {
  const view = src.view(options);
  return src.exclusive(options, operation =>
    src.scoped(options.scope, operation, async scope => {
      await src.invalidate();
      operation.signal.throwIfAborted();
      const observed = await capture(src.page(), {
        ...observationOptions(view),
        scope,
        requireScope: true,
        signal: operation.signal,
        deadline: operation.deadline,
      });
      try {
        operation.signal.throwIfAborted();
        src.setSnapshotCapture(observed);
        setPreviousSnapshot(observed.data);
        return observed.data;
      } catch (error) {
        await observed.dispose();
        throw error;
      }
    }),
  );
}

export async function extractStructuredOp<S extends z.ZodType>(
  src: Pick<BrowserHostAdapterSource, 'page' | 'view' | 'engine' | 'exclusive' | 'scoped' | 'invalidate'>,
  instruction: string,
  schema: S,
  options: ExtractOptions,
): Promise<ExtractResult<z.output<S>>> {
  const view = src.view(options);
  return src.exclusive(options, operation =>
    src.scoped(options.scope, operation, async scope => {
      await src.invalidate();
      operation.signal.throwIfAborted();
      const observed = await capture(src.page(), {
        ...observationOptions(view),
        scope,
        requireScope: true,
        recordsScope: options.recordsScope,
        signal: operation.signal,
        deadline: operation.deadline,
      });
      try {
        return await extractStructured(observed.data, instruction, schema, src.engine, operation.signal, view.maxCandidates);
      } finally {
        await observed.dispose();
      }
    }),
  );
}
