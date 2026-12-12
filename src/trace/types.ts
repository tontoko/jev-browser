import type { Page } from 'playwright-core';
import type { JevBrowser } from '../browser.js';
import type { ActorSessionPool } from '../replay/actor-pool.js';
import type { CompletedTraceStep, TraceFieldDiff, TraceReplayFailure } from './diagnostics.js';
import type { FaultScope } from './fault-scope.js';
import type { Trace, TraceFaultItem, TraceStep } from './schema.js';

export type TraceFaultCleanup = () => Promise<void> | void;

export interface TraceSetupContext {
  readonly trace: Trace;
  readonly browser?: JevBrowser;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly signal?: AbortSignal;
}

export interface TraceActionContext {
  readonly browser: JevBrowser;
  readonly page: Page;
  readonly step: TraceStep;
  readonly stepIndex: number;
  readonly actor?: string;
  readonly trace: Trace;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly signal?: AbortSignal;
}

export interface TraceEnvironmentContext {
  readonly browser?: JevBrowser;
  readonly page?: Page;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly faultScope: FaultScope;
  readonly step: TraceStep;
  readonly stepIndex: number;
  readonly actor?: string;
  readonly trace: Trace;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly signal?: AbortSignal;
}

export interface TraceFaultContext {
  readonly fault: TraceFaultItem;
  readonly browser?: JevBrowser;
  readonly page?: Page;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly faultScope: FaultScope;
  readonly trace: Trace;
  readonly signal?: AbortSignal;
}

export interface TraceOracleContext {
  readonly phase: 'init' | 'step';
  readonly stepIndex: number | null;
  readonly step?: TraceStep;
  readonly actor?: string;
  readonly expectedState: unknown;
  readonly browser?: JevBrowser;
  readonly page?: Page;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly trace: Trace;
  readonly signal?: AbortSignal;
}

export interface TraceOracleVerdict {
  readonly ok: boolean;
  readonly message?: string;
  readonly observedState?: unknown;
  readonly diffs?: readonly TraceFieldDiff[];
}

export type TraceActionHandler = (ctx: TraceActionContext) => Promise<void> | void;
export type TraceEnvironmentHandler = (ctx: TraceEnvironmentContext) => Promise<TraceFaultCleanup | void> | TraceFaultCleanup | void;
export type TraceFaultHandler = (ctx: TraceFaultContext) => Promise<TraceFaultCleanup | void> | TraceFaultCleanup | void;
export type TraceActorResolver = (actor: string | undefined, step: TraceStep | undefined) => Promise<JevBrowser> | JevBrowser;
export type TraceObserveFn = (ctx: TraceOracleContext) => Promise<unknown> | unknown;
export type TraceVerifyFn = (ctx: TraceOracleContext) => Promise<TraceOracleVerdict | void> | TraceOracleVerdict | void;

export interface TraceReplayAdapterBase {
  /** Single-page JevBrowser instance (used when not mapping multiple actors). */
  readonly browser?: JevBrowser;
  /** Multi-tab or multi-Page actor mapping keyed by actor name. */
  readonly actors?: Readonly<Record<string, JevBrowser>>;
  /** Optional ActorSessionPool for dynamic multi-tab or isolated-context actor resolution. */
  readonly actorPool?: ActorSessionPool;
  /** Optional default actor key in `actors` (or single-browser mode) when `step.actor` is omitted or matched. */
  readonly defaultActor?: string;
  /** Optional dynamic resolver returning an existing JevBrowser for an actor/step. */
  readonly actorResolver?: TraceActorResolver;
  /** Optional setup hook executed once before `init` oracle verification. */
  readonly setup?: (ctx: TraceSetupContext) => Promise<void> | void;
  /** Action step handlers (`kind: "action"`), either a map by `step.action` or a catch-all function. */
  readonly actions: Readonly<Record<string, TraceActionHandler>> | TraceActionHandler;
  /** Environment step handlers (`kind: "environment"`), either a map by `step.action` or a catch-all function. */
  readonly environment?: Readonly<Record<string, TraceEnvironmentHandler>> | TraceEnvironmentHandler;
  /** Fault hooks for `trace.fault`, either a map by fault key or a catch-all function. May return teardown callbacks. */
  readonly faults?: Readonly<Record<string, TraceFaultHandler>> | TraceFaultHandler;
  /** Optional custom comparator used with `observe`. Defaults to `diffStates`. */
  readonly compareState?: (expected: unknown, observed: unknown, ctx: TraceOracleContext) => readonly TraceFieldDiff[];
}

export type TraceReplayAdapter =
  | (TraceReplayAdapterBase & {
      /** Deterministic DOM/extracted state observer compared against `trace.init` and `step.state`. */
      readonly observe: TraceObserveFn;
      /** Deterministic post-init and post-step verifier (`until`, Playwright assertions, or structured verdict). */
      readonly verify?: TraceVerifyFn;
    })
  | (TraceReplayAdapterBase & {
      /** Deterministic DOM/extracted state observer compared against `trace.init` and `step.state`. */
      readonly observe?: TraceObserveFn;
      /** Deterministic post-init and post-step verifier (`until`, Playwright assertions, or structured verdict). */
      readonly verify: TraceVerifyFn;
    });

export interface UnverifiedTraceReplayAdapter extends TraceReplayAdapterBase {
  /** Deterministic DOM/extracted state observer compared against `trace.init` and `step.state`. */
  readonly observe?: TraceObserveFn;
  /** Deterministic post-init and post-step verifier (`until`, Playwright assertions, or structured verdict). */
  readonly verify?: TraceVerifyFn;
}

export interface TraceReplayOptions {
  /** Maximum steps allowed when validating raw trace input (default 1000). */
  readonly maxSteps?: number;
  /** Optional AbortSignal to cancel replay cleanly. */
  readonly signal?: AbortSignal;
  /** When true, throws a BrowserError on replay failure instead of returning `{ ok: false }`. */
  readonly throwOnFailure?: boolean;
  /**
   * Explicit opt-out allowing replay without `observe`/`verify` or with steps omitting `step.state`
   * when only `observe` is configured. Defaults to `false` (fail closed).
   */
  readonly allowUnverifiedReplay?: boolean;
}

export interface TraceReplaySuccess {
  readonly ok: true;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly stepCount: number;
  readonly durationMs: number;
  readonly cleanupCount: number;
}

export interface TraceReplayFailed {
  readonly ok: false;
  readonly failure: TraceReplayFailure;
  readonly formattedFailure: string;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly stepCount: number;
  readonly durationMs: number;
  readonly cleanupCount: number;
  readonly cleanupErrors?: readonly string[];
}

export type TraceReplayResult = TraceReplaySuccess | TraceReplayFailed;
