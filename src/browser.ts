import type { Page } from 'playwright-core';
import type { z } from 'zod';
import type { DecisionEngine } from './decision.js';
import { applyPreviewCss, runDesignAudit, type DesignAuditOptions, type DesignAuditResult } from './design-audit.js';
import { BrowserError } from './errors.js';
import { inspectCanvas, inspectGpuInfo, type CanvasInspectOptions, type CanvasInspectResult, type GpuInfoResult } from './gpu-lab.js';
import { imageUnderstanding, type ImageUnderstanding, type ScreenDecideRequest, type VisualDecisionResult } from './image-understanding.js';
import { NativeBrowser } from './native.js';
import { nativeReadOnly, parseNative, type NativeCommand } from './native-schemas.js';
import type { Captured, Scope } from './observation.js';
import { createDecisionEngine } from './openai-decision.js';
import type { PerfAuditOptions, PerfAuditResult } from './perf-audit.js';
import type { RedirectGuard } from './redirect-guard.js';
import type { BlockedPolicyEvent } from './safety-policy.js';
import type { ScreenController, ScreenRequest, ScreenResult } from './screen.js';
import { screenJudge, type ScreenJudge, type ScreenJudgeRequest, type ScreenJudgeResult } from './screen-judge.js';
import { diffSnapshots, type SnapshotDiff } from './snapshot-diff.js';
import type { TrajectoryStore } from './trajectory.js';
import type { ActionPlan, ActOptions, ActResult, BrowserLaunchOptions, BrowserOptions, DiagnoseResult, ExtractOptions, ExtractResult, FindElementsQuery, FindElementsResult, OperationOptions, ReadPageResult, ResumeOptions, RunOptions, RunResult, SemanticCompareOptions, SemanticComparisonRequest, SemanticComparisonResult, SemanticLocateOptions, SemanticTarget, Snapshot, WebMcpToolInfo } from './types.js';
import { chooseActionOp, executeActOp } from './browser/action-execution.js';
import { releaseContinuationPages, storeContinuation } from './browser/continuations.js';
import { resumeGoalOp, runGoalOp } from './browser/goal-runner.js';
import { acquirePageLease, assertPageLeaseOwner, captureSnapshotOp, createActionHost, createGoalHost, createScreenHost, createSemanticHost, extractStructuredOp, hasPageLease, isExternalPage, markExternalPage, releasePageLeases, resolveNativeTarget, withScopedRef, type BrowserHostAdapterSource } from './browser/hosts.js';
import { getManagedContextPolicy, hasNetworkOrGpuPolicy, installNetworkPolicies, validateNavigationURL } from './browser/launch-and-policy.js';
import { getNodeRuntime, requireNodeRuntime, type LaunchCoreMeta } from './browser/runtime-adapters.js';
import { buildDiagnoseResult, captureAnnotatedScreenshot, executeWebMcp, extractPageContent, filterSnapshotElements, runPerfAuditOp, type TakeScreenshotRequest } from './browser/page-inspection.js';
import { ensureScreenController, runScreenOp, screenDecideOp, screenJudgeOp } from './browser/screen-ops.js';
import { compareSemanticBatchOp, locateSemanticBatchOp } from './browser/semantic-ops.js';
import { SETTLE_GRACE_MS, buildView, classifyFailure, positiveInteger, remainingTime, resolveTrajectoryConfig, settle, tabClosed, within, wrapDecisionCache, type ContinuationState, type Limits, type Operation, type Pending, type ResolvedTrajectoryConfig, type View } from './browser/shared.js';
import { SnapshotBaselineStore } from './browser/snapshot-baseline.js';

const pendingLaunchMeta = new WeakMap<BrowserOptions, LaunchCoreMeta>();

function sanitizeBrowserOptions(options: BrowserOptions): BrowserOptions {
  const sanitized: BrowserOptions = { page: options.page };
  if (options.provider !== undefined) sanitized.provider = options.provider;
  if (options.model !== undefined) sanitized.model = options.model;
  if (options.timeoutMs !== undefined) sanitized.timeoutMs = options.timeoutMs;
  if (options.fetch !== undefined) sanitized.fetch = options.fetch;
  if (options.fileRoots !== undefined) sanitized.fileRoots = [...options.fileRoots];
  if (options.outputDir !== undefined) sanitized.outputDir = options.outputDir;
  if (options.allowEvaluate !== undefined) sanitized.allowEvaluate = options.allowEvaluate;
  if (options.captureDialogs !== undefined) sanitized.captureDialogs = options.captureDialogs;
  if (options.screenOnly !== undefined) sanitized.screenOnly = options.screenOnly;
  if (options.screenFollowPopups !== undefined) sanitized.screenFollowPopups = options.screenFollowPopups;
  if (options.allowCommand !== undefined) sanitized.allowCommand = options.allowCommand;
  if (options.decisionCacheFile !== undefined) sanitized.decisionCacheFile = options.decisionCacheFile;
  if (options.trajectoryFile !== undefined) sanitized.trajectoryFile = options.trajectoryFile;
  if (options.blockResources !== undefined) sanitized.blockResources = [...options.blockResources];
  if (options.allowedDomains !== undefined) sanitized.allowedDomains = [...options.allowedDomains];
  if (options.gpu !== undefined) sanitized.gpu = options.gpu;
  if (options.gpuInspect !== undefined) sanitized.gpuInspect = options.gpuInspect;
  if (options.storageStateTtlMs !== undefined) sanitized.storageStateTtlMs = options.storageStateTtlMs;
  if (options.safetyPolicy !== undefined) sanitized.safetyPolicy = options.safetyPolicy;
  if (options.allowUnverifiedRedirects !== undefined) sanitized.allowUnverifiedRedirects = options.allowUnverifiedRedirects;
  if (options.maxElements !== undefined) sanitized.maxElements = options.maxElements;
  if (options.maxTexts !== undefined) sanitized.maxTexts = options.maxTexts;
  if (options.maxCandidates !== undefined) sanitized.maxCandidates = options.maxCandidates;
  if (options.allowAction !== undefined) sanitized.allowAction = options.allowAction;
  return sanitized;
}

export class JevBrowser {
  private currentPage: Page;
  private readonly leasedPages = new Set<Page>();
  get page(): Page { return this.currentPage; }
  get isClosed(): boolean { return this.closed; }
  get screenOnly(): boolean { return this.options.screenOnly === true; }
  private screenController?: ScreenController;
  private readonly nativeBrowser: NativeBrowser;
  private snapshotCapture?: Captured;
  private readonly options: BrowserOptions;
  private readonly browserEngine?: string;
  private readonly launchEvidence?: Record<string, unknown>;
  readonly #apiKey?: string;
  readonly #headers?: Record<string, string>;
  readonly #baseURL?: string;
  readonly #vision?: ImageUnderstanding;
  readonly #judge?: ScreenJudge & { defaultThreshold?: number };
  private readonly timeoutMs: number;
  private readonly limits: Limits;
  private readonly lifetime = new AbortController();
  private engineInstance?: DecisionEngine;
  private ownedCleanup?: () => Promise<void>;
  private pending?: Pending;
  private readonly continuations = new Map<string, ContinuationState>();
  private readonly continuationPages = new Map<Page, () => void>();
  private active?: Promise<unknown>;
  private closed = false;
  private closePromise?: Promise<void>;
  private readonly startedAt = new Date().toISOString();
  private policyReady?: Promise<void>;
  private policyRouteCleanup?: () => Promise<void>;
  private redirectGuard?: RedirectGuard;
  private lastScreenshotHash?: string;
  private previousPerfAudit?: PerfAuditResult;
  private readonly blockedPolicyEvents: BlockedPolicyEvent[] = [];
  private defaultTrajectoryStore?: TrajectoryStore;
  private readonly snapshotBaselines = new SnapshotBaselineStore();
  private ownedStores: { close(): Promise<void> }[] = [];

  constructor(options: BrowserOptions) {
    if (!isExternalPage(options.page)) getNodeRuntime()?.assertPlaywrightCore();
    this.currentPage = options.page;
    const launchMeta = pendingLaunchMeta.get(options);
    if (launchMeta) pendingLaunchMeta.delete(options);
    this.browserEngine = launchMeta?.browserEngine;
    this.launchEvidence = launchMeta?.launchEvidence;
    this.options = sanitizeBrowserOptions(options);
    this.#apiKey = options.apiKey;
    if (options.headers !== undefined) this.#headers = { ...options.headers };
    this.#baseURL = options.baseURL;
    if (options.vision !== undefined) this.#vision = imageUnderstanding(options.vision);
    if (options.judge !== undefined) this.#judge = screenJudge(options.judge);
    if (options.engine) this.engineInstance = wrapDecisionCache(options.engine, this.options, this.ownedStores);
    if (options.screenFollowPopups && !options.screenOnly) {
      throw new BrowserError('CONFIG', 'screenFollowPopups requires screenOnly; without it, the tabs tool selects new tabs.');
    }
    this.timeoutMs = positiveInteger(options.timeoutMs ?? 30_000, 'timeoutMs');
    this.limits = {
      maxElements: positiveInteger(options.maxElements ?? 120, 'maxElements'),
      maxTexts: positiveInteger(options.maxTexts ?? 160, 'maxTexts'),
      maxCandidates: positiveInteger(options.maxCandidates ?? 250, 'maxCandidates'),
    };
    this.nativeBrowser = new NativeBrowser(
      {
        page: () => this.page,
        select: page => this.selectPage(page),
        resolve: (target, frame) => this.resolveNative(target, frame),
        validateURL: async url => {
          await this.ensureNetworkPolicies();
          return this.validURL(url);
        },
      },
      {
        fileRoots: this.options.fileRoots,
        outputDir: this.options.outputDir,
        captureDialogs: this.options.captureDialogs,
        allowEvaluate: this.options.allowEvaluate,
      },
    );
    if (hasNetworkOrGpuPolicy(this.options)) {
      this.policyReady = this.setupNetworkPolicies();
      void this.policyReady.catch(() => undefined);
    }
  }

  private async setupNetworkPolicies(): Promise<void> {
    const managed = getManagedContextPolicy(this.page.context());
    if (managed) {
      const installed = await managed;
      this.redirectGuard = installed.redirectGuard;
      return;
    }
    const installed = await installNetworkPolicies(this.page, this.options, event => this.recordBlocked(event), this.browserEngine);
    this.redirectGuard = installed.redirectGuard;
    this.policyRouteCleanup = installed.cleanup;
  }

  private recordBlocked(event: BlockedPolicyEvent): void {
    this.blockedPolicyEvents.push(event);
    if (this.blockedPolicyEvents.length > 50) this.blockedPolicyEvents.shift();
  }

  private async ensureNetworkPolicies(): Promise<void> {
    if (this.policyReady) await this.policyReady;
  }

  private async selectPage(page: Page): Promise<void> {
    assertPageLeaseOwner(page, this);
    if (this.active) acquirePageLease(page, this, this.leasedPages);
    await this.redirectGuard?.guardPage(page);
    await this.invalidate();
    this.currentPage = page;
  }

  static attachExternal(options: BrowserOptions, cleanup: () => Promise<void>): JevBrowser {
    markExternalPage(options.page);
    const core = new JevBrowser(options);
    core.ownedCleanup = cleanup;
    return core;
  }

  static async launch(options: BrowserLaunchOptions = {}): Promise<JevBrowser> {
    return requireNodeRuntime('JevBrowser.launch()').launchBrowser(options, async (coreOptions, cleanup, meta) => {
      if (meta) pendingLaunchMeta.set(coreOptions, meta);
      const core = new JevBrowser(coreOptions);
      core.ownedCleanup = cleanup;
      if (core.policyReady) await core.policyReady;
      return core;
    });
  }

  private validURL(url: string): string {
    return validateNavigationURL(url, this.options, event => this.recordBlocked(event));
  }

  private resolveNative(target: string, frameIndex?: number) {
    return resolveNativeTarget(this.page, this.snapshotCapture, this.pending, target, frameIndex);
  }

  async native(command: NativeCommand, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    const parsed = parseNative(command);
    return this.exclusive(options, async operation => {
      const context = { signal: operation.signal, timeoutMs: remainingTime(operation) };
      if (this.options.allowCommand && (await this.options.allowCommand(structuredClone(parsed), context)) !== true) {
        throw new BrowserError('ACTION_DENIED', 'The caller policy denied this native operation.');
      }
      operation.signal.throwIfAborted();
      const mutates =
        !nativeReadOnly.has(parsed.command) &&
        !(parsed.command === 'tabs' && parsed.action === 'list') &&
        !(parsed.command === 'downloads' && parsed.action === 'list');
      if (mutates) operation.effect = true;
      try {
        return await this.nativeBrowser.execute(parsed, { signal: operation.signal, timeoutMs: remainingTime(operation) });
      } finally {
        if (mutates) await this.invalidatePlan();
      }
    }, parsed.command);
  }

  private hostSource(): BrowserHostAdapterSource {
    return {
      page: () => this.page, options: this.options, launchEvidence: this.launchEvidence, screenOnly: this.screenOnly, startedAt: this.startedAt,
      nativeBrowser: this.nativeBrowser, continuations: this.continuations, continuationPages: this.continuationPages,
      blockedPolicyEvents: this.blockedPolicyEvents, view: options => this.view(options), engine: () => this.engine(),
      selectPage: page => this.selectPage(page), invalidate: () => this.invalidate(), invalidatePlan: () => this.invalidatePlan(),
      getController: () => this.screenController, setController: controller => { this.screenController = controller; },
      snapshotCapture: () => this.snapshotCapture, setSnapshotCapture: captured => { this.snapshotCapture = captured; },
      getPending: () => this.pending, setPending: pending => { this.pending = pending; },
      resolveTrajectory: override => this.resolveTrajectoryStore(override),
      exclusive: (options, fn, command) => this.exclusive(options, fn, command),
      scoped: (scope, operation, fn) => this.scoped(scope, operation, fn),
      snapshot: (options, updateBaseline = false) => this.captureSnapshot(options, updateBaseline), native: (cmd, options) => this.native(cmd, options),
      getLastHash: () => this.lastScreenshotHash, setLastHash: hash => { this.lastScreenshotHash = hash; },
      getPreviousPerfAudit: () => this.previousPerfAudit, setPreviousPerfAudit: result => { this.previousPerfAudit = result; },
      assertSemanticBatch: (requests, options) => this.assertSemanticBatch(requests, options),
      designAudit: options => this.designAudit(options), screenJudge: (request, options) => this.screenJudge(request, options),
      storeContinuation: (id, state) => this.storeContinuation(id, state),
    };
  }

  private storeContinuation(id: string, state: ContinuationState): void {
    storeContinuation(this.continuations, this.continuationPages, id, state);
  }

  async recordScreenDenied(command: string): Promise<void> {
    await ensureScreenController(createScreenHost(this.hostSource())).deny(command);
  }

  async screen(request: ScreenRequest, options: OperationOptions = {}): Promise<ScreenResult> {
    return this.exclusive(options, operation => runScreenOp(createScreenHost(this.hostSource()), request, options, operation), 'screen');
  }

  get hasVision(): boolean { return this.#vision !== undefined; }

  async screenDecide(request: ScreenDecideRequest, options: OperationOptions = {}): Promise<VisualDecisionResult> {
    return screenDecideOp(createScreenHost(this.hostSource()), this.#vision, request, options);
  }

  get hasJudge(): boolean { return this.#judge !== undefined; }

  async screenJudge(request: ScreenJudgeRequest, options: OperationOptions = {}): Promise<ScreenJudgeResult> {
    return screenJudgeOp(createScreenHost(this.hostSource()), this.#judge, request, options);
  }

  private engine(): DecisionEngine {
    if (!this.engineInstance) {
      this.engineInstance = wrapDecisionCache(
        createDecisionEngine({
          ...this.options,
          ...(this.#apiKey !== undefined ? { apiKey: this.#apiKey } : {}),
          ...(this.#headers !== undefined ? { headers: { ...this.#headers } } : {}),
          ...(this.#baseURL !== undefined ? { baseURL: this.#baseURL } : {}),
        }),
        this.options,
        this.ownedStores,
      );
    }
    return this.engineInstance;
  }

  private async exclusive<T>(options: OperationOptions, fn: (operation: Operation) => Promise<T>, command?: string): Promise<T> {
    if (this.closed) throw new BrowserError('CLOSED', 'This browser session is closed.');
    if (this.active || hasPageLease(this.page)) {
      throw new BrowserError('BUSY', 'This Page already has an active operation. Await it, or use a separate Page.', { retryable: true });
    }
    if (this.page.isClosed() && command !== 'tabs' && command !== 'screen') throw tabClosed();
    if (!(command === 'screen' && this.screenOnly)) this.nativeBrowser.guard(command);
    const timeoutMs = positiveInteger(options.timeoutMs ?? this.timeoutMs, 'timeoutMs');
    const budget = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([this.lifetime.signal, budget, ...(options.signal ? [options.signal] : [])]);
    const operation: Operation = { signal, budget, deadline: performance.now() + timeoutMs, timeoutMs };
    if (signal.aborted) throw classifyFailure(signal.reason, operation, this.lifetime.signal.reason, this.page.isClosed());
    acquirePageLease(this.page, this, this.leasedPages);
    this.nativeBrowser.operate(true);
    const task = Promise.resolve().then(async () => { await this.policyReady; return fn(operation); });
    this.active = task;
    try {
      return await settle(task, signal);
    } catch (error) {
      throw classifyFailure(error, operation, this.lifetime.signal.reason, this.page.isClosed());
    } finally {
      this.nativeBrowser.operate(false);
      if (this.active === task) this.active = undefined;
      releasePageLeases(this, this.leasedPages);
    }
  }

  private async invalidatePlan(): Promise<void> {
    const previous = this.pending;
    this.pending = undefined;
    await previous?.captured.dispose();
  }

  private async invalidate(): Promise<void> {
    await this.invalidatePlan();
    const snapshot = this.snapshotCapture;
    this.snapshotCapture = undefined;
    await snapshot?.dispose();
  }

  private view(options: OperationOptions): View { return buildView(this.limits, options); }

  private scoped<T>(scope: string | undefined, operation: Operation, fn: (scope: Scope | undefined) => Promise<T>): Promise<T> {
    return withScopedRef(this.page, this.snapshotCapture, this.pending, scope, operation, fn);
  }

  private resolveTrajectoryStore(override?: RunOptions['trajectory']): ResolvedTrajectoryConfig | undefined {
    return resolveTrajectoryConfig(this.options, override, {
      getDefault: () => this.defaultTrajectoryStore,
      setDefault: store => { this.defaultTrajectoryStore = store; },
      ownedStores: this.ownedStores,
      engineInstance: this.engineInstance,
    });
  }

  async goto(url: string, options: OperationOptions = {}): Promise<{ url: string }> {
    const result = await this.native({ command: 'navigate', url: this.validURL(url) }, options);
    return { url: String(result.url) };
  }

  private captureSnapshot(options: OperationOptions = {}, updateBaseline = true): Promise<Snapshot> {
    return captureSnapshotOp(
      this.hostSource(),
      updateBaseline ? (page, snapshot) => { this.snapshotBaselines.set(page, options, snapshot); } : undefined,
      options,
    );
  }

  async snapshot(options: OperationOptions = {}): Promise<Snapshot> {
    return this.captureSnapshot(options, true);
  }

  async snapshotDiff(options: OperationOptions = {}): Promise<SnapshotDiff> {
    const prev = this.snapshotBaselines.get(this.page, options);
    return diffSnapshots(prev, await this.captureSnapshot(options, true));
  }

  async findElements(query: FindElementsQuery = {}, options: OperationOptions = {}): Promise<FindElementsResult> {
    return filterSnapshotElements(await this.captureSnapshot(options, false), query);
  }

  async takeScreenshot(request: TakeScreenshotRequest = {}, options: OperationOptions = {}): Promise<Record<string, unknown>> {
    return captureAnnotatedScreenshot(this.hostSource(), request, options);
  }

  async readPage(options: OperationOptions & { maxChars?: number } = {}): Promise<ReadPageResult> {
    const maxChars = Math.min(Math.max(options.maxChars ?? 12_000, 200), 100_000);
    return this.exclusive(options, () => extractPageContent(this.page, maxChars), 'read');
  }

  async webmcp(
    request: { action: 'list' | 'call'; name?: string; args?: Record<string, unknown> },
    options: OperationOptions = {},
  ): Promise<{ supported: boolean; untrusted: true; tools?: WebMcpToolInfo[]; result?: unknown }> {
    return this.exclusive(options, () => executeWebMcp(this.page, request), 'webmcp');
  }

  async gpuInfo(options: OperationOptions = {}): Promise<GpuInfoResult> {
    return this.exclusive(options, () => inspectGpuInfo(this.page), 'gpu_info');
  }

  async canvasInspect(options: OperationOptions & CanvasInspectOptions = {}): Promise<CanvasInspectResult> {
    return this.exclusive(options, () => inspectCanvas(this.page, options), 'canvas_inspect');
  }

  async designAudit(options: OperationOptions & DesignAuditOptions = {}): Promise<DesignAuditResult> {
    return this.exclusive(options, () => runDesignAudit(this.page, options), 'design_audit');
  }

  async previewCss(
    request: { action: 'apply' | 'clear'; css?: string; id?: string },
    options: OperationOptions = {},
  ): Promise<{ status: 'applied' | 'cleared'; id: string; activeCount: number }> {
    return this.exclusive(options, () => applyPreviewCss(this.page, request), 'preview_css');
  }

  async perfAudit(options: OperationOptions & PerfAuditOptions = {}): Promise<PerfAuditResult> {
    const src = this.hostSource();
    return runPerfAuditOp({ ...src, exclusive: (opts, fn, command) => this.exclusive(opts, () => fn(), command) }, options);
  }

  getBlockedPolicyEvents(): BlockedPolicyEvent[] { return [...this.blockedPolicyEvents]; }

  async diagnose(options: OperationOptions = {}): Promise<DiagnoseResult> {
    const src = this.hostSource();
    return buildDiagnoseResult({ ...src, exclusive: (opts, fn, command) => this.exclusive(opts, () => fn(), command) }, options);
  }

  async locateSemantic(description: string, options: SemanticLocateOptions = {}): Promise<SemanticTarget> {
    return (await this.locateSemanticBatch([description], options))[0]!;
  }

  async locateSemanticBatch(descriptions: string[], options: SemanticLocateOptions = {}): Promise<SemanticTarget[]> {
    return locateSemanticBatchOp(createSemanticHost(this.hostSource()), descriptions, options);
  }

  async compareSemanticBatch(requests: SemanticComparisonRequest[], options: SemanticCompareOptions = {}): Promise<SemanticComparisonResult[]> {
    return compareSemanticBatchOp(createSemanticHost(this.hostSource()), requests, options, false);
  }

  async compareSemantic(request: SemanticComparisonRequest, options: SemanticCompareOptions = {}): Promise<SemanticComparisonResult> {
    return (await this.compareSemanticBatch([request], options))[0]!;
  }

  async assertSemantic(request: SemanticComparisonRequest, options: SemanticCompareOptions = {}): Promise<SemanticComparisonResult> {
    return (await this.assertSemanticBatch([request], options))[0]!;
  }

  async assertSemanticBatch(requests: SemanticComparisonRequest[], options: SemanticCompareOptions = {}): Promise<SemanticComparisonResult[]> {
    return compareSemanticBatchOp(createSemanticHost(this.hostSource()), requests, options, true);
  }

  async screenshot(options: OperationOptions = {}): Promise<Buffer> {
    return this.exclusive(options, async operation => {
      operation.signal.throwIfAborted();
      return this.page.screenshot({ type: 'png', timeout: remainingTime(operation), signal: operation.signal });
    });
  }

  async observe(instruction: string, options: ActOptions = {}): Promise<ActionPlan | null> {
    this.view(options);
    return this.exclusive(options, async operation => {
      const result = await chooseActionOp(createActionHost(this.hostSource()), instruction, options, operation, [], false);
      return result === 'done' ? null : result;
    });
  }

  async act(instructionOrPlan: string | Pick<ActionPlan, 'id'>, options: ActOptions = {}): Promise<ActResult> {
    const view = this.view(options);
    return this.exclusive(options, operation => executeActOp(createActionHost(this.hostSource()), instructionOrPlan, options, view, operation));
  }

  async extract<S extends z.ZodType>(instruction: string, schema: S, options: ExtractOptions = {}): Promise<ExtractResult<z.output<S>>> {
    return extractStructuredOp(this.hostSource(), instruction, schema, options);
  }

  agent(defaults: RunOptions = {}) {
    return {
      execute: (request: string | (RunOptions & { instruction: string })) => {
        if (typeof request === 'string') return this.run(request, defaults);
        const { instruction, ...options } = request;
        return this.run(instruction, { ...defaults, ...options });
      },
    };
  }

  async run(instruction: string, options: RunOptions = {}): Promise<RunResult> {
    return runGoalOp(createGoalHost(this.hostSource()), instruction, options);
  }

  async resume(continuationId: string, options: ResumeOptions = {}): Promise<RunResult> {
    return resumeGoalOp(createGoalHost(this.hostSource()), continuationId, options);
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.ownedStores.splice(0).map(s => s.close()));
    return (this.closePromise ??= (async () => {
      this.closed = true;
      this.lifetime.abort();
      await within(
        (async () => {
          await this.nativeBrowser.dispose();
          await this.active?.catch(() => undefined);
          await this.invalidate();
        })(),
        SETTLE_GRACE_MS,
      );
      this.continuations.clear();
      releaseContinuationPages(this.continuations, this.continuationPages, true);
      await this.policyRouteCleanup?.();
      this.screenController?.close();
      await this.ownedCleanup?.();
    })());
  }

  async [Symbol.asyncDispose](): Promise<void> { await this.close(); }
}
