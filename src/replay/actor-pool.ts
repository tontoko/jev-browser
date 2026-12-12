import type { BrowserContextOptions, Page } from 'playwright-core';
import { JevBrowser } from '../browser.js';
import { hasNetworkOrGpuPolicy } from '../browser/launch-and-policy.js';
import { BrowserError } from '../errors.js';
import type { BlockedPolicyEvent } from '../safety-policy.js';
import {
  ActorAllocationTracker,
  assertSessionOpen,
  assertTargetOpen,
  closeSessionResources,
  createPinnedSessionRecord,
  extractActorFromParam,
  removeSessionPages,
  validateActorId,
  type ActorSessionRecord,
} from './actor-pool-lifecycle.js';
import {
  ContextPolicyCoordinator,
  snapshotActorBrowserOptions,
  snapshotPoolOptions,
  type SnapshottedPoolOptions,
} from './actor-pool-policy.js';
import {
  DEFAULT_ACTOR_ID,
  type ActorBrowserOptions,
  type ActorSession,
  type ActorSessionPoolMode,
  type ActorSessionPoolOptions,
  type FixedMapActorPoolOptions,
  type IsolatedContextActorPoolOptions,
  type ReplayStepContext,
  type ReplayStepOutcome,
  type ReplayTrace,
  type ReplayTraceStep,
  type SharedContextActorPoolOptions,
  type SinglePageActorPoolOptions,
} from './actor-pool-types.js';

export {
  DEFAULT_ACTOR_ID,
  type ActorBrowserOptions,
  type ActorSession,
  type ActorSessionPoolMode,
  type ActorSessionPoolOptions,
  type FixedMapActorPoolOptions,
  type IsolatedContextActorPoolOptions,
  type ReplayStepContext,
  type ReplayStepOutcome,
  type ReplayTrace,
  type ReplayTraceStep,
  type SharedContextActorPoolOptions,
  type SinglePageActorPoolOptions,
};

function isJevBrowser(target: Page | JevBrowser): target is JevBrowser {
  return target instanceof JevBrowser;
}

/**
 * Per-actor JevBrowser session pool for deterministic single-page and multi-actor replay.
 *
 * Maps logical actor IDs strictly by string key (never by positional index into `context.pages()`),
 * pins each actor session to its bound `Page` (plus its own `tabs new`/popup pages) to prevent cross-actor
 * hijacking and `pageLeases` `BUSY` collisions, deduplicates context-wide network policies across modes,
 * guards against closed targets and re-entrant `onActorCreated` hooks, and closes only pool-owned resources.
 */
export class ActorSessionPool {
  readonly mode: ActorSessionPoolMode;
  readonly defaultActorId: string;
  private readonly options: SnapshottedPoolOptions;
  private readonly sessions = new Map<string, ActorSessionRecord>();
  private readonly pageToActor = new Map<Page, string>();
  private readonly pendingActors = new Map<string, Promise<ActorSessionRecord>>();
  private readonly policyCoordinator: ContextPolicyCoordinator;
  private readonly allocationTracker = new ActorAllocationTracker();
  private readonly blockedEvents: BlockedPolicyEvent[] = [];
  private closed = false;
  private closePromise?: Promise<void>;

  constructor(options: ActorSessionPoolOptions) {
    const snap = snapshotPoolOptions(options);
    this.options = snap;
    this.mode = snap.mode;
    this.defaultActorId = validateActorId(snap.defaultActorId ?? DEFAULT_ACTOR_ID);
    this.policyCoordinator = new ContextPolicyCoordinator(
      event => this.recordBlocked(event),
      snap.mode === 'shared-context' ? snap.context : undefined,
    );

    if (snap.mode === 'single') {
      const hasPage = snap.page !== undefined;
      const hasBrowser = snap.browser !== undefined;
      if (hasPage === hasBrowser) {
        throw new BrowserError('CONFIG', 'Single-page actor pool requires exactly one of page or browser.');
      }
      const target = snap.browser ?? snap.page!;
      this.registerInternal(this.defaultActorId, target, snap.browserOptions, false);
      return;
    }

    if (snap.mode === 'shared-context') {
      for (const [id, override] of snap.actorOptions) {
        if (hasNetworkOrGpuPolicy(override)) {
          throw new BrowserError(
            'CONFIG',
            `Actor "${id}" cannot specify per-actor network or GPU policies in shared-context mode; configure shared policies via browserOptions or use isolated-context mode.`,
          );
        }
      }
      if (hasNetworkOrGpuPolicy(snap.browserOptions)) {
        this.policyCoordinator.installSharedContextPolicy(snap.context, snap.browserOptions!);
      }
      if (snap.initialActors.length > 0) {
        this.registerInitialActors(snap.initialActors);
      }
      return;
    }

    if (snap.mode === 'isolated-context') {
      if (snap.initialActors.length > 0) {
        this.registerInitialActors(snap.initialActors);
      }
      return;
    }

    if (snap.initialActors.length === 0) {
      throw new BrowserError('CONFIG', 'Fixed actor pool requires at least one pre-created actor.');
    }
    this.registerInitialActors(snap.initialActors);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get size(): number {
    return this.sessions.size;
  }

  get blockedPolicyEvents(): readonly BlockedPolicyEvent[] {
    return this.blockedEvents;
  }

  actorIds(): string[] {
    return [...this.sessions.keys()];
  }

  has(actorId: string): boolean {
    return this.sessions.has(actorId);
  }

  get(actorId: string = this.defaultActorId): ActorSession | undefined {
    return this.sessions.get(actorId);
  }

  /**
   * Register a caller-owned Page or JevBrowser under a logical actor ID.
   * Rejects duplicate actor IDs, duplicate Page references, closed targets, and invalid per-actor policy overrides.
   */
  register(actorId: string, target: Page | JevBrowser, options?: ActorBrowserOptions): ActorSession {
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    if (this.mode === 'single') {
      throw new BrowserError('CONFIG', 'Cannot register additional actors in single-page actor pool.');
    }
    const id = validateActorId(actorId);
    const snapOverride = snapshotActorBrowserOptions(options);
    const { merged, hasPerActorPolicy } = this.resolveActorOptions(id, snapOverride);
    return this.registerInternal(id, target, merged, hasPerActorPolicy);
  }

  /**
   * Remove an actor binding from the pool and close any pool-owned resources for that actor.
   * Returns true if the actor was present and evicted, or false if not registered.
   */
  async evict(actorId: string): Promise<boolean> {
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    const id = validateActorId(actorId);
    if (this.pendingActors.has(id)) {
      throw new BrowserError('CONFIG', `Actor "${id}" is currently being allocated and cannot be evicted.`);
    }
    const record = this.sessions.get(id);
    if (!record) return false;

    this.sessions.delete(id);
    removeSessionPages(record, this.pageToActor);
    record.detachGuards();
    await closeSessionResources(record);
    await this.policyCoordinator.detachActorContext(id, record.context);
    return true;
  }

  /**
   * Atomically validate a fresh open target, evict any existing binding for `actorId`, and bind the new target.
   */
  async replace(actorId: string, target: Page | JevBrowser, options?: ActorBrowserOptions): Promise<ActorSession> {
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    const id = validateActorId(actorId);
    if (this.mode === 'single' && id !== this.defaultActorId) {
      throw new BrowserError('CONFIG', 'Cannot register additional actors in single-page actor pool.');
    }
    if (this.pendingActors.has(id)) {
      throw new BrowserError('CONFIG', `Actor "${id}" is currently being allocated and cannot be replaced.`);
    }
    const snapOverride = snapshotActorBrowserOptions(options);
    const { merged, hasPerActorPolicy } = this.resolveActorOptions(id, snapOverride);
    this.validateRegistrationTarget(id, target, hasPerActorPolicy, id);

    const existing = this.sessions.get(id);
    if (existing) {
      this.sessions.delete(id);
      removeSessionPages(existing, this.pageToActor);
      existing.detachGuards();
      await closeSessionResources(existing);
      await this.policyCoordinator.detachActorContext(id, existing.context);
    }

    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    return this.registerInternal(id, target, merged, hasPerActorPolicy);
  }

  /**
   * Resolve an existing actor session by logical actor ID, or dynamically allocate one in pool-managed modes.
   */
  async acquire(actorId: string = this.defaultActorId): Promise<ActorSession> {
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    const id = validateActorId(actorId);
    this.allocationTracker.assertNotReentrant(id);
    await this.policyCoordinator.waitReady();
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    const existing = this.sessions.get(id);
    if (existing) {
      assertSessionOpen(id, existing);
      return existing;
    }

    const inFlight = this.pendingActors.get(id);
    if (inFlight) return inFlight;

    if (this.options.mode === 'single') {
      throw new BrowserError(
        'CONFIG',
        `Actor "${id}" is not registered in single-page actor pool (only "${this.defaultActorId}" is bound).`,
      );
    }
    if (this.options.mode === 'fixed') {
      throw new BrowserError(
        'CONFIG',
        `Actor "${id}" is not registered in fixed actor pool. Registered actors: ${this.actorIds().join(', ')}.`,
      );
    }
    if (!this.options.allowDynamicActors) {
      const registered = this.actorIds();
      const suffix = registered.length > 0 ? ` Registered actors: ${registered.join(', ')}.` : '';
      throw new BrowserError('CONFIG', `Actor "${id}" is not registered and dynamic actor creation is disabled.${suffix}`);
    }

    const allocation = this.allocateActor(id);
    this.pendingActors.set(id, allocation);
    try {
      return await allocation;
    } finally {
      if (this.pendingActors.get(id) === allocation) {
        this.pendingActors.delete(id);
      }
    }
  }

  /** Resolve the logical actor ID for a plain-JSON trace step, defaulting to `defaultActorId`. */
  resolveStepActor(step: Pick<ReplayTraceStep, 'actor' | 'param'>): string {
    if (typeof step.actor === 'string' && step.actor.trim().length > 0) {
      return step.actor;
    }
    return extractActorFromParam(step.param) ?? this.defaultActorId;
  }

  /** Acquire the actor session for `actorId` and execute `fn` against it. */
  async runAs<T>(actorId: string | undefined, fn: (session: ActorSession) => Promise<T> | T): Promise<T> {
    const session = await this.acquire(actorId);
    return fn(session);
  }

  /**
   * Replay a plain-JSON trace sequentially by routing each step to its logical actor's dedicated session.
   */
  async replayTrace<TState, TStep extends ReplayTraceStep, TResult = void>(
    trace: ReplayTrace<TState, TStep>,
    executeStep: (context: ReplayStepContext<TState, TStep>) => Promise<TResult> | TResult,
  ): Promise<ReplayStepOutcome<TResult>[]> {
    const outcomes: ReplayStepOutcome<TResult>[] = [];
    for (let index = 0; index < trace.steps.length; index += 1) {
      const step = trace.steps[index]!;
      const actorId = this.resolveStepActor(step);
      const session = await this.acquire(actorId);
      const result = await executeStep({ index, step, actorId, session, trace });
      outcomes.push({ index, actorId, action: step.action, result });
    }
    return outcomes;
  }

  /**
   * Close only JevBrowser, Page, extra pool-owned tabs, and BrowserContext instances owned by this pool.
   * Caller-borrowed Pages and JevBrowser instances are left open.
   */
  async close(): Promise<void> {
    return (this.closePromise ??= (async () => {
      this.closed = true;
      await Promise.allSettled([...this.pendingActors.values()]);
      const records = [...this.sessions.values()];
      this.sessions.clear();
      this.pageToActor.clear();
      this.pendingActors.clear();

      for (const record of records) {
        await closeSessionResources(record);
      }

      await this.policyCoordinator.closeAll();
    })());
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private recordBlocked(event: BlockedPolicyEvent): void {
    this.blockedEvents.push(event);
    if (this.blockedEvents.length > 50) this.blockedEvents.shift();
  }

  private registerInitialActors(entries: ReadonlyArray<readonly [string, Page | JevBrowser]>): void {
    try {
      for (const [rawId, target] of entries) {
        const id = validateActorId(rawId);
        const { merged, hasPerActorPolicy } = this.resolveActorOptions(id);
        this.registerInternal(id, target, merged, hasPerActorPolicy);
      }
    } catch (error) {
      for (const record of this.sessions.values()) {
        record.detachGuards();
        if (record.owned.browser) void record.browser.close().catch(() => undefined);
      }
      this.sessions.clear();
      this.pageToActor.clear();
      this.policyCoordinator.cleanupAllFireAndForget();
      throw error;
    }
  }

  private resolveActorOptions(
    actorId: string,
    override?: ActorBrowserOptions,
  ): { merged: ActorBrowserOptions; hasPerActorPolicy: boolean } {
    const base = this.options.browserOptions;
    const perActor = this.options.mode === 'single' ? undefined : this.options.actorOptions.get(actorId);
    const hasPerActorPolicy = hasNetworkOrGpuPolicy(perActor) || hasNetworkOrGpuPolicy(override);
    return {
      merged: { ...base, ...perActor, ...override },
      hasPerActorPolicy,
    };
  }

  private validateRegistrationTarget(
    id: string,
    target: Page | JevBrowser,
    hasPerActorPolicy: boolean,
    excludeActorId?: string,
  ): Page {
    assertTargetOpen(id, target);
    const page = isJevBrowser(target) ? target.page : target;
    const duplicateOwner = this.pageToActor.get(page);
    if (duplicateOwner !== undefined && duplicateOwner !== excludeActorId) {
      throw new BrowserError(
        'CONFIG',
        `Duplicate Page reference: Page is already bound to actor "${duplicateOwner}" and cannot also be bound to "${id}".`,
      );
    }
    const context = page.context();
    if (this.options.mode === 'shared-context' && context !== this.options.context) {
      throw new BrowserError(
        'CONFIG',
        `Actor "${id}" Page belongs to a different BrowserContext than the shared-context pool.`,
      );
    }
    this.policyCoordinator.validateActorPolicy({
      mode: this.mode,
      actorId: id,
      context,
      hasPerActorPolicy,
      excludeActorId,
    });
    return page;
  }

  private registerInternal(
    actorId: string,
    target: Page | JevBrowser,
    browserOptions: ActorBrowserOptions | undefined,
    hasPerActorPolicy: boolean,
  ): ActorSessionRecord {
    const id = validateActorId(actorId);
    if (this.sessions.has(id) || this.pendingActors.has(id)) {
      throw new BrowserError('CONFIG', `Actor "${id}" is already registered in this session pool.`);
    }
    const page = this.validateRegistrationTarget(id, target, hasPerActorPolicy);
    const ownsBrowser = !isJevBrowser(target);
    this.policyCoordinator.attachActorContext({
      actorId: id,
      context: page.context(),
      ownsBrowser,
      effectiveOptions: browserOptions,
      hasPerActorPolicy,
    });
    const browser = isJevBrowser(target) ? target : new JevBrowser({ ...browserOptions, page });
    const record = createPinnedSessionRecord(id, browser, page, { browser: ownsBrowser, page: false, context: false }, this.pageToActor);
    this.sessions.set(id, record);
    this.pageToActor.set(page, id);
    return record;
  }

  private async allocateActor(actorId: string): Promise<ActorSessionRecord> {
    if (this.options.mode !== 'shared-context' && this.options.mode !== 'isolated-context') {
      throw new BrowserError('CONFIG', `Dynamic actor allocation is not supported in "${this.mode}" mode.`);
    }

    const ownsContext = this.options.mode === 'isolated-context';
    const context = ownsContext
      ? await this.options.browser.newContext({
          ...this.options.contextOptions,
          ...this.options.actorContextOptions.get(actorId),
        } as BrowserContextOptions)
      : this.options.context;

    let page: Page | undefined;
    let record: ActorSessionRecord | undefined;
    try {
      if (this.closed) throw new BrowserError('CLOSED', 'This actor session pool is closed.');
      page = await context.newPage();
      if (this.closed) throw new BrowserError('CLOSED', 'This actor session pool is closed.');

      const { merged, hasPerActorPolicy } = this.resolveActorOptions(actorId);
      this.policyCoordinator.validateActorPolicy({ mode: this.mode, actorId, context, hasPerActorPolicy });
      this.policyCoordinator.attachActorContext({
        actorId,
        context,
        ownsBrowser: true,
        effectiveOptions: merged,
        hasPerActorPolicy,
      });

      const browser = new JevBrowser({ ...merged, page });
      record = createPinnedSessionRecord(actorId, browser, page, { browser: true, page: true, context: ownsContext }, this.pageToActor);
      const onActorCreated = this.options.onActorCreated;
      if (onActorCreated) {
        await this.allocationTracker.run(actorId, () => onActorCreated(record!));
      }
      if (this.closed) throw new BrowserError('CLOSED', 'This actor session pool is closed.');
      assertSessionOpen(actorId, record);
      this.sessions.set(actorId, record);
      this.pageToActor.set(page, actorId);
      return record;
    } catch (error) {
      if (record) {
        removeSessionPages(record, this.pageToActor);
        await closeSessionResources(record);
      } else if (ownsContext) {
        await context.close().catch(() => undefined);
      } else if (page) {
        await page.close().catch(() => undefined);
      }
      await this.policyCoordinator.detachActorContext(actorId, context);
      throw error;
    }
  }
}
