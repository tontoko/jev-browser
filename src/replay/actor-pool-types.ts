import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright-core';
import type { JevBrowser } from '../browser.js';
import type { BrowserOptions } from '../types.js';

export const DEFAULT_ACTOR_ID = 'default';

export type ActorBrowserOptions = Omit<BrowserOptions, 'page'>;

export type ActorSessionPoolMode = 'single' | 'shared-context' | 'isolated-context' | 'fixed';

export interface ActorSession {
  readonly actorId: string;
  readonly browser: JevBrowser;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly owned: {
    readonly browser: boolean;
    readonly page: boolean;
    readonly context: boolean;
  };
}

export interface SinglePageActorPoolOptions {
  readonly mode: 'single';
  /** Caller-owned Playwright Page bound to the default actor. Not closed by pool.close(). */
  readonly page?: Page;
  /** Caller-owned JevBrowser bound to the default actor. Not closed by pool.close(). */
  readonly browser?: JevBrowser;
  /** Logical actor ID for the single bound session (defaults to 'default'). */
  readonly defaultActorId?: string;
  /** Default JevBrowser options used when wrapping a supplied Page. */
  readonly browserOptions?: ActorBrowserOptions;
}

export interface SharedContextActorPoolOptions {
  readonly mode: 'shared-context';
  /** Shared BrowserContext where each dynamically allocated actor gets its own Page via context.newPage(). */
  readonly context: BrowserContext;
  /** Optional pre-created Pages or JevBrowser instances keyed by logical actor ID. Caller-owned. */
  readonly actors?: Readonly<Record<string, Page | JevBrowser>>;
  /** Default actor ID used when a call or trace step omits an actor ID (defaults to 'default'). */
  readonly defaultActorId?: string;
  /** Default JevBrowser options for pool-created JevBrowser instances. Shared network policies are installed once at the context level. */
  readonly browserOptions?: ActorBrowserOptions;
  /** Optional per-actor JevBrowser option overrides (network/GPU policies must be configured via browserOptions in shared-context mode). */
  readonly actorOptions?: Readonly<Record<string, ActorBrowserOptions>>;
  /** Whether unallocated actor IDs are created dynamically via context.newPage() (defaults to true). */
  readonly allowDynamicActors?: boolean;
  /** Optional hook invoked once after a new Page and JevBrowser are allocated for an actor. */
  readonly onActorCreated?: (session: ActorSession) => Promise<void> | void;
}

export interface IsolatedContextActorPoolOptions {
  readonly mode: 'isolated-context';
  /** Playwright Browser used to allocate one isolated BrowserContext and Page per dynamically created actor. */
  readonly browser: Browser;
  /** Optional pre-created Pages or JevBrowser instances keyed by logical actor ID. Caller-owned. */
  readonly actors?: Readonly<Record<string, Page | JevBrowser>>;
  /** Default actor ID used when a call or trace step omits an actor ID (defaults to 'default'). */
  readonly defaultActorId?: string;
  /** Default BrowserContextOptions for newly created actor contexts. */
  readonly contextOptions?: BrowserContextOptions;
  /** Optional per-actor BrowserContextOptions overrides merged over contextOptions. */
  readonly actorContextOptions?: Readonly<Record<string, BrowserContextOptions>>;
  /** Default JevBrowser options for pool-created JevBrowser instances. */
  readonly browserOptions?: ActorBrowserOptions;
  /** Optional per-actor JevBrowser option overrides merged over browserOptions. */
  readonly actorOptions?: Readonly<Record<string, ActorBrowserOptions>>;
  /** Whether unallocated actor IDs are created dynamically via browser.newContext() (defaults to true). */
  readonly allowDynamicActors?: boolean;
  /** Optional hook invoked once after a new isolated BrowserContext, Page, and JevBrowser are allocated for an actor. */
  readonly onActorCreated?: (session: ActorSession) => Promise<void> | void;
}

export interface FixedMapActorPoolOptions {
  readonly mode: 'fixed';
  /** Pre-created Pages or JevBrowser instances keyed by logical actor ID. Caller-owned. */
  readonly actors: Readonly<Record<string, Page | JevBrowser>>;
  /** Default actor ID used when a call or trace step omits an actor ID (defaults to 'default'). */
  readonly defaultActorId?: string;
  /** Default JevBrowser options used when wrapping supplied Pages. */
  readonly browserOptions?: ActorBrowserOptions;
  /** Optional per-actor JevBrowser option overrides merged over browserOptions. */
  readonly actorOptions?: Readonly<Record<string, ActorBrowserOptions>>;
}

export type ActorSessionPoolOptions =
  | SinglePageActorPoolOptions
  | SharedContextActorPoolOptions
  | IsolatedContextActorPoolOptions
  | FixedMapActorPoolOptions;

/** Plain-JSON trace step shape compatible with external model-checker traces (zero runtime dependency). */
export interface ReplayTraceStep {
  readonly action: string;
  readonly kind?: 'action' | 'environment';
  readonly actor?: string;
  readonly param?: unknown;
}

export interface ReplayTrace<TState = unknown, TStep extends ReplayTraceStep = ReplayTraceStep> {
  readonly init: TState;
  readonly steps: readonly TStep[];
  readonly fault?: unknown;
}

export interface ReplayStepContext<TState = unknown, TStep extends ReplayTraceStep = ReplayTraceStep> {
  readonly index: number;
  readonly step: TStep;
  readonly actorId: string;
  readonly session: ActorSession;
  readonly trace: ReplayTrace<TState, TStep>;
}

export interface ReplayStepOutcome<TResult = void> {
  readonly index: number;
  readonly actorId: string;
  readonly action: string;
  readonly result: TResult;
}
