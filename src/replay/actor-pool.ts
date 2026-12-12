import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright-core';
import { JevBrowser } from '../browser.js';
import { hasNetworkOrGpuPolicy, installContextNetworkPolicies } from '../browser/launch-and-policy.js';
import { BrowserError } from '../errors.js';
import type { BlockedPolicyEvent } from '../safety-policy.js';
import {
  cloneActorBrowserOptions,
  cloneActorBrowserOptionsMap,
  cloneBrowserContextOptions,
  cloneBrowserContextOptionsMap,
  extractActorFromParam,
  isJevBrowser,
  validateActorId,
} from './actor-pool-options.js';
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

interface ActorSessionRecord extends ActorSession {
  readonly owned: {
    readonly browser: boolean;
    readonly page: boolean;
    readonly context: boolean;
  };
}

/**
 * Per-actor JevBrowser session pool for deterministic single-page and multi-actor replay.
 *
 * Maps logical actor IDs strictly by string key (never by positional index into `context.pages()`),
 * binds each actor to its own `Page` and `JevBrowser` to avoid `pageLeases` `BUSY` collisions,
 * deduplicates context-wide network policies in shared-context mode, and closes only pool-owned resources.
 */
export class ActorSessionPool {
  readonly mode: ActorSessionPoolMode;
  readonly defaultActorId: string;
  readonly #browserOptions?: ActorBrowserOptions;
  readonly #actorOptions?: Readonly<Record<string, ActorBrowserOptions>>;
  readonly #contextOptions?: BrowserContextOptions;
  readonly #actorContextOptions?: Readonly<Record<string, BrowserContextOptions>>;
  private readonly allowDynamicActors: boolean;
  private readonly sharedContext?: BrowserContext;
  private readonly isolatedBrowser?: Browser;
  private readonly onActorCreated?: (session: ActorSession) => Promise<void> | void;
  private readonly sessions = new Map<string, ActorSessionRecord>();
  private readonly pageToActor = new Map<Page, string>();
  private readonly pendingActors = new Map<string, Promise<ActorSessionRecord>>();
  private readonly sharedPolicyCleanups: Array<() => Promise<void>> = [];
  private readonly sharedPolicyReadies: Array<Promise<unknown>> = [];
  private readonly blockedEvents: BlockedPolicyEvent[] = [];
  private closed = false;
  private closePromise?: Promise<void>;

  constructor(options: ActorSessionPoolOptions) {
    this.mode = options.mode;
    this.defaultActorId = validateActorId(options.defaultActorId ?? DEFAULT_ACTOR_ID);
    const isDynamicMode = options.mode === 'shared-context' || options.mode === 'isolated-context';
    this.#browserOptions = cloneActorBrowserOptions(options.browserOptions);
    this.#actorOptions = options.mode === 'single' ? undefined : cloneActorBrowserOptionsMap(options.actorOptions);
    this.#contextOptions = options.mode === 'isolated-context' ? cloneBrowserContextOptions(options.contextOptions) : undefined;
    this.#actorContextOptions = options.mode === 'isolated-context' ? cloneBrowserContextOptionsMap(options.actorContextOptions) : undefined;
    this.allowDynamicActors = isDynamicMode && options.allowDynamicActors !== false;
    this.sharedContext = options.mode === 'shared-context' ? options.context : undefined;
    this.isolatedBrowser = options.mode === 'isolated-context' ? options.browser : undefined;
    this.onActorCreated = isDynamicMode ? options.onActorCreated : undefined;

    if (options.mode === 'single') {
      const hasPage = options.page !== undefined;
      const hasBrowser = options.browser !== undefined;
      if (hasPage === hasBrowser) {
        throw new BrowserError('CONFIG', 'Single-page actor pool requires exactly one of page or browser.');
      }
      const target = options.browser ?? options.page!;
      this.registerInternal(this.defaultActorId, target, this.#browserOptions);
      return;
    }

    if (options.mode === 'shared-context') {
      if (this.#actorOptions) {
        for (const [id, override] of Object.entries(this.#actorOptions)) {
          if (hasNetworkOrGpuPolicy(override)) {
            throw new BrowserError(
              'CONFIG',
              `Actor "${id}" cannot specify per-actor network or GPU policies in shared-context mode; configure shared policies via browserOptions or use isolated-context mode.`,
            );
          }
        }
      }
      if (hasNetworkOrGpuPolicy(this.#browserOptions)) {
        this.installSharedContextPolicy(options.context, this.#browserOptions!);
      }
      if (options.actors) {
        this.registerInitialActors(options.actors, this.#browserOptions, this.#actorOptions);
      }
      return;
    }

    if (options.mode === 'isolated-context') {
      if (options.actors) {
        this.registerInitialActors(options.actors, this.#browserOptions, this.#actorOptions);
      }
      return;
    }

    const entries = Object.entries(options.actors);
    if (entries.length === 0) {
      throw new BrowserError('CONFIG', 'Fixed actor pool requires at least one pre-created actor.');
    }
    this.installSharedPoliciesForFixedActors(entries, this.#browserOptions, this.#actorOptions);
    this.registerInitialActors(options.actors, this.#browserOptions, this.#actorOptions);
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
   * Rejects duplicate actor IDs and duplicate Page references with BrowserError('CONFIG').
   */
  register(actorId: string, target: Page | JevBrowser, options?: ActorBrowserOptions): ActorSession {
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    if (this.mode === 'single') {
      throw new BrowserError('CONFIG', 'Cannot register additional actors in single-page actor pool.');
    }
    if (this.mode === 'shared-context' && hasNetworkOrGpuPolicy(options)) {
      throw new BrowserError(
        'CONFIG',
        `Actor "${actorId}" cannot specify per-actor network or GPU policies in shared-context mode; configure shared policies via browserOptions or use isolated-context mode.`,
      );
    }
    const mergedOptions = this.mergeBrowserOptions(actorId, options);
    return this.registerInternal(actorId, target, mergedOptions);
  }

  /**
   * Resolve an existing actor session by logical actor ID, or dynamically allocate one in pool-managed modes.
   */
  async acquire(actorId: string = this.defaultActorId): Promise<ActorSession> {
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    const id = validateActorId(actorId);
    if (this.sharedPolicyReadies.length > 0) {
      await Promise.all(this.sharedPolicyReadies);
    }
    if (this.closed) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    const existing = this.sessions.get(id);
    if (existing) {
      if (existing.page.isClosed()) {
        throw new BrowserError('TAB_CLOSED', `The Page bound to actor "${id}" is closed.`);
      }
      return existing;
    }

    const inFlight = this.pendingActors.get(id);
    if (inFlight) return inFlight;

    if (this.mode === 'single') {
      throw new BrowserError(
        'CONFIG',
        `Actor "${id}" is not registered in single-page actor pool (only "${this.defaultActorId}" is bound).`,
      );
    }
    if (this.mode === 'fixed') {
      throw new BrowserError(
        'CONFIG',
        `Actor "${id}" is not registered in fixed actor pool. Registered actors: ${this.actorIds().join(', ')}.`,
      );
    }
    if (!this.allowDynamicActors) {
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
   * Close only JevBrowser, Page, and BrowserContext instances owned by this pool.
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
        if (record.owned.browser) {
          await record.browser.close().catch(() => undefined);
        }
        if (record.owned.context) {
          await record.context.close().catch(() => undefined);
        } else if (record.owned.page) {
          await record.page.close().catch(() => undefined);
        }
      }

      const cleanups = this.sharedPolicyCleanups.splice(0);
      for (const cleanup of cleanups) {
        await cleanup().catch(() => undefined);
      }
    })());
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  private recordBlocked(event: BlockedPolicyEvent): void {
    this.blockedEvents.push(event);
    if (this.blockedEvents.length > 50) this.blockedEvents.shift();
  }

  private installSharedContextPolicy(context: BrowserContext, options: ActorBrowserOptions): void {
    const installed = installContextNetworkPolicies(context, options, event => this.recordBlocked(event));
    this.sharedPolicyReadies.push(installed.ready);
    this.sharedPolicyCleanups.push(installed.cleanup);
  }

  private installSharedPoliciesForFixedActors(
    entries: Array<[string, Page | JevBrowser]>,
    browserOptions: ActorBrowserOptions | undefined,
    actorOptions: Readonly<Record<string, ActorBrowserOptions>> | undefined,
  ): void {
    const wrappedPagesByContext = new Map<BrowserContext, string[]>();
    for (const [id, target] of entries) {
      if (isJevBrowser(target)) continue;
      const context = target.context();
      const list = wrappedPagesByContext.get(context);
      if (list) list.push(id);
      else wrappedPagesByContext.set(context, [id]);
    }
    const sharedContexts: BrowserContext[] = [];
    for (const [context, actorIds] of wrappedPagesByContext) {
      if (actorIds.length < 2) continue;
      for (const id of actorIds) {
        const perActor = actorOptions && Object.hasOwn(actorOptions, id) ? actorOptions[id] : undefined;
        if (hasNetworkOrGpuPolicy(perActor)) {
          throw new BrowserError(
            'CONFIG',
            `Actor "${id}" shares a BrowserContext with other fixed actors and cannot specify per-actor network or GPU policies; configure shared policies via browserOptions.`,
          );
        }
      }
      sharedContexts.push(context);
    }
    if (hasNetworkOrGpuPolicy(browserOptions)) {
      for (const context of sharedContexts) {
        this.installSharedContextPolicy(context, browserOptions!);
      }
    }
  }

  private registerInitialActors(
    actors: Readonly<Record<string, Page | JevBrowser>>,
    browserOptions: ActorBrowserOptions | undefined,
    actorOptions: Readonly<Record<string, ActorBrowserOptions>> | undefined,
  ): void {
    try {
      for (const [id, target] of Object.entries(actors)) {
        const perActor = actorOptions && Object.hasOwn(actorOptions, id) ? actorOptions[id] : undefined;
        const merged = { ...browserOptions, ...perActor };
        this.registerInternal(id, target, merged);
      }
    } catch (error) {
      for (const record of this.sessions.values()) {
        if (record.owned.browser) void record.browser.close().catch(() => undefined);
      }
      this.sessions.clear();
      this.pageToActor.clear();
      for (const cleanup of this.sharedPolicyCleanups.splice(0)) {
        void cleanup().catch(() => undefined);
      }
      throw error;
    }
  }

  private mergeBrowserOptions(actorId: string, override?: ActorBrowserOptions): ActorBrowserOptions {
    const base = this.#browserOptions;
    const map = this.#actorOptions;
    const perActor = map && Object.hasOwn(map, actorId) ? map[actorId] : undefined;
    return { ...base, ...perActor, ...override };
  }

  private registerInternal(
    actorId: string,
    target: Page | JevBrowser,
    browserOptions: ActorBrowserOptions | undefined,
  ): ActorSessionRecord {
    const id = validateActorId(actorId);
    if (this.sessions.has(id) || this.pendingActors.has(id)) {
      throw new BrowserError('CONFIG', `Actor "${id}" is already registered in this session pool.`);
    }
    const page = isJevBrowser(target) ? target.page : target;
    const duplicateOwner = this.pageToActor.get(page);
    if (duplicateOwner !== undefined) {
      throw new BrowserError(
        'CONFIG',
        `Duplicate Page reference: Page is already bound to actor "${duplicateOwner}" and cannot also be bound to "${id}".`,
      );
    }
    const context = page.context();
    if (this.mode === 'shared-context' && context !== this.sharedContext) {
      throw new BrowserError(
        'CONFIG',
        `Actor "${id}" Page belongs to a different BrowserContext than the shared-context pool.`,
      );
    }
    const ownsBrowser = !isJevBrowser(target);
    const browser = isJevBrowser(target) ? target : new JevBrowser({ ...browserOptions, page });
    const record: ActorSessionRecord = {
      actorId: id,
      browser,
      page,
      context,
      owned: {
        browser: ownsBrowser,
        page: false,
        context: false,
      },
    };
    this.sessions.set(id, record);
    this.pageToActor.set(page, id);
    return record;
  }

  private async allocateActor(actorId: string): Promise<ActorSessionRecord> {
    if (this.mode === 'shared-context' && this.sharedContext) {
      const page = await this.sharedContext.newPage();
      let browser: JevBrowser | undefined;
      try {
        if (this.closed) {
          throw new BrowserError('CLOSED', 'This actor session pool is closed.');
        }
        browser = new JevBrowser({ ...this.mergeBrowserOptions(actorId), page });
        const record: ActorSessionRecord = {
          actorId,
          browser,
          page,
          context: this.sharedContext,
          owned: { browser: true, page: true, context: false },
        };
        if (this.onActorCreated) {
          await this.onActorCreated(record);
        }
        if (this.closed) {
          throw new BrowserError('CLOSED', 'This actor session pool is closed.');
        }
        this.sessions.set(actorId, record);
        this.pageToActor.set(page, actorId);
        return record;
      } catch (error) {
        await browser?.close().catch(() => undefined);
        await page.close().catch(() => undefined);
        throw error;
      }
    }

    if (this.mode === 'isolated-context' && this.isolatedBrowser) {
      const perActorCtx =
        this.#actorContextOptions && Object.hasOwn(this.#actorContextOptions, actorId)
          ? this.#actorContextOptions[actorId]
          : undefined;
      const contextOptions: BrowserContextOptions = {
        ...this.#contextOptions,
        ...perActorCtx,
      };
      const context = await this.isolatedBrowser.newContext(contextOptions);
      let browser: JevBrowser | undefined;
      try {
        if (this.closed) {
          throw new BrowserError('CLOSED', 'This actor session pool is closed.');
        }
        const page = await context.newPage();
        browser = new JevBrowser({ ...this.mergeBrowserOptions(actorId), page });
        const record: ActorSessionRecord = {
          actorId,
          browser,
          page,
          context,
          owned: { browser: true, page: true, context: true },
        };
        if (this.onActorCreated) {
          await this.onActorCreated(record);
        }
        if (this.closed) {
          throw new BrowserError('CLOSED', 'This actor session pool is closed.');
        }
        this.sessions.set(actorId, record);
        this.pageToActor.set(page, actorId);
        return record;
      } catch (error) {
        await browser?.close().catch(() => undefined);
        await context.close().catch(() => undefined);
        throw error;
      }
    }

    throw new BrowserError('CONFIG', `Dynamic actor allocation is not supported in "${this.mode}" mode.`);
  }
}
