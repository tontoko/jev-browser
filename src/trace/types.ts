import type { BrowserContext, Page, Request, Route } from 'playwright-core';
import type { z } from 'zod';
import type { JevBrowser } from '../browser.js';
import type { NativeCommand } from '../native-schemas.js';
import type { ExtractOptions, OperationContext, RunAssertion } from '../types.js';

export type TraceStepKind = 'action' | 'environment';

export interface TraceStep<Param = unknown> {
  readonly action: string;
  readonly kind: TraceStepKind;
  readonly param?: Param;
  readonly actor?: string;
}

export interface Trace<Init = unknown, Param = unknown, Fault = unknown> {
  readonly init: Init;
  readonly steps: readonly TraceStep<Param>[];
  readonly fault?: Fault;
}

export interface TraceActorBinding {
  readonly browser?: JevBrowser;
  readonly page?: Page;
}

export interface ResolvedTraceActor {
  readonly name: string;
  readonly browser?: JevBrowser;
  readonly page: Page;
  readonly context: BrowserContext;
}

export type NativeRouteInstallCommand = Omit<
  Extract<NativeCommand, { command: 'route' }>,
  'command' | 'action'
> & {
  readonly action: 'fulfill' | 'abort';
};

export type RouteUrlMatcher = string | RegExp | ((url: URL) => boolean);
export type RouteHandler = (route: Route, request: Request) => Promise<void> | void;

export interface FaultCleanupError {
  readonly index: number;
  readonly label: string;
  readonly message: string;
}

export interface FaultCleanupResult {
  readonly status: 'clean' | 'partial-error';
  readonly total: number;
  readonly cleaned: number;
  readonly errors: readonly FaultCleanupError[];
  readonly durationMs: number;
}

export interface FaultScope {
  readonly size: number;
  readonly disposed: boolean;
  routePage(
    page: Page,
    url: RouteUrlMatcher,
    handler: RouteHandler,
    options?: { times?: number },
  ): Promise<void>;
  routeContext(
    context: BrowserContext,
    url: RouteUrlMatcher,
    handler: RouteHandler,
    options?: { times?: number },
  ): Promise<void>;
  routeNative(browser: JevBrowser, command: NativeRouteInstallCommand): Promise<void>;
  addDisposer(disposer: () => Promise<void> | void, label?: string): void;
}

export interface OracleExecutionContext {
  readonly phase: 'init' | 'step';
  readonly stepIndex: number;
  readonly step?: TraceStep;
  readonly trace: Trace;
  readonly actor: string;
  readonly browser?: JevBrowser;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly actors: Readonly<Record<string, ResolvedTraceActor>>;
  readonly operation: OperationContext;
}

export interface NativeAssertOracleCheck {
  readonly kind: 'native-assert';
  readonly name?: string;
  readonly actor?: string;
  readonly assertion: RunAssertion;
  readonly expected?: unknown;
  readonly observe?: (ctx: OracleExecutionContext) => Promise<unknown> | unknown;
}

export interface PlaywrightOracleCheck {
  readonly kind: 'playwright-assert';
  readonly name?: string;
  readonly actor?: string;
  readonly assert: (ctx: OracleExecutionContext) => Promise<void> | void;
  readonly expected?: unknown;
  readonly observe?: (ctx: OracleExecutionContext) => Promise<unknown> | unknown;
}

export interface UntilOracleCheck {
  readonly kind: 'until';
  readonly name?: string;
  readonly actor?: string;
  readonly check: (page: Page, operation: OperationContext) => Promise<boolean> | boolean;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly expected?: unknown;
  readonly observe?: (ctx: OracleExecutionContext) => Promise<unknown> | unknown;
}

export type ExtractComparisonResult = boolean | { readonly pass: boolean; readonly message?: string };

export interface ExtractOracleCheck<T = unknown, E = T> {
  readonly kind: 'extract';
  readonly name?: string;
  readonly actor?: string;
  readonly instruction: string;
  readonly schema: z.ZodType<T>;
  readonly options?: ExtractOptions;
  readonly expected: E;
  readonly compare?: (extracted: T, expected: E) => ExtractComparisonResult;
}

export type OracleCheck =
  | NativeAssertOracleCheck
  | PlaywrightOracleCheck
  | UntilOracleCheck
  | ExtractOracleCheck;

export interface OracleOutcome {
  readonly name: string;
  readonly kind: OracleCheck['kind'];
  readonly actor: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly expected?: unknown;
  readonly observed?: unknown;
  readonly message?: string;
}

export type TraceFailureReason =
  | 'oracle-failed'
  | 'action-error'
  | 'environment-error'
  | 'fault-error'
  | 'init-error'
  | 'timeout'
  | 'aborted';

export interface TraceMismatchDiagnostic {
  readonly phase: 'init' | 'step';
  readonly stepIndex: number;
  readonly action: string;
  readonly kind: 'init' | TraceStepKind;
  readonly actor: string;
  readonly reason: TraceFailureReason;
  readonly oracleName?: string;
  readonly oracleKind?: OracleCheck['kind'];
  readonly message: string;
  readonly expected?: unknown;
  readonly observed?: unknown;
}

export interface TraceStepResult {
  readonly phase: 'init' | 'step';
  readonly stepIndex: number;
  readonly action: string;
  readonly kind: 'init' | TraceStepKind;
  readonly actor: string;
  readonly status: 'passed' | 'failed';
  readonly actionDurationMs: number;
  readonly oracleDurationMs: number;
  readonly totalDurationMs: number;
  readonly oracles: readonly OracleOutcome[];
  readonly failure?: TraceMismatchDiagnostic;
}

export interface TraceReplayResult {
  readonly status: 'passed' | 'failed';
  readonly totalSteps: number;
  readonly completedSteps: number;
  readonly durationMs: number;
  readonly init: TraceStepResult;
  readonly steps: readonly TraceStepResult[];
  readonly failure?: TraceMismatchDiagnostic;
  readonly cleanup: FaultCleanupResult;
}

export interface TraceInitContext<Init = unknown, Param = unknown, Fault = unknown> {
  readonly init: Init;
  readonly trace: Trace<Init, Param, Fault>;
  readonly actor: string;
  readonly browser?: JevBrowser;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly actors: Readonly<Record<string, ResolvedTraceActor>>;
  readonly faultScope: FaultScope;
  readonly operation: OperationContext;
}

export interface TraceFaultContext<Init = unknown, Param = unknown, Fault = unknown> {
  readonly fault: Fault;
  readonly trace: Trace<Init, Param, Fault>;
  readonly actor: string;
  readonly browser?: JevBrowser;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly actors: Readonly<Record<string, ResolvedTraceActor>>;
  readonly faultScope: FaultScope;
  readonly operation: OperationContext;
}

export interface TraceStepContext<Init = unknown, Param = unknown, Fault = unknown> {
  readonly step: TraceStep<Param>;
  readonly stepIndex: number;
  readonly trace: Trace<Init, Param, Fault>;
  readonly actor: string;
  readonly browser?: JevBrowser;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly actors: Readonly<Record<string, ResolvedTraceActor>>;
  readonly faultScope: FaultScope;
  readonly operation: OperationContext;
}

export type TraceStepHandler<Init = unknown, Param = unknown, Fault = unknown> = (
  ctx: TraceStepContext<Init, Param, Fault>,
) => Promise<void> | void;

export type TraceStepHandlerMap<Init = unknown, Param = unknown, Fault = unknown> =
  | TraceStepHandler<Init, Param, Fault>
  | Readonly<Record<string, TraceStepHandler<Init, Param, Fault>>>;

export interface TraceOracleHookContext<Init = unknown, Param = unknown, Fault = unknown> {
  readonly phase: 'init' | 'step';
  readonly stepIndex: number;
  readonly step?: TraceStep<Param>;
  readonly trace: Trace<Init, Param, Fault>;
  readonly actor: string;
  readonly browser?: JevBrowser;
  readonly page: Page;
  readonly context: BrowserContext;
  readonly actors: Readonly<Record<string, ResolvedTraceActor>>;
  readonly operation: OperationContext;
}

export type TraceOraclesProvider<Init = unknown, Param = unknown, Fault = unknown> =
  | readonly OracleCheck[]
  | ((
      ctx: TraceOracleHookContext<Init, Param, Fault>,
    ) =>
      | readonly OracleCheck[]
      | OracleCheck
      | null
      | undefined
      | Promise<readonly OracleCheck[] | OracleCheck | null | undefined>);

export interface TraceReplayOptions<Init = unknown, Param = unknown, Fault = unknown> {
  readonly browser?: JevBrowser;
  readonly page?: Page;
  readonly context?: BrowserContext;
  readonly actors?: Readonly<Record<string, TraceActorBinding>>;
  readonly defaultActor?: string;
  readonly resolveActor?: (
    step: TraceStep<Param>,
    stepIndex: number,
    trace: Trace<Init, Param, Fault>,
  ) => string;
  readonly onInit?: (ctx: TraceInitContext<Init, Param, Fault>) => Promise<void> | void;
  readonly onFault?: (ctx: TraceFaultContext<Init, Param, Fault>) => Promise<void> | void;
  readonly actions: TraceStepHandlerMap<Init, Param, Fault>;
  readonly environments?: TraceStepHandlerMap<Init, Param, Fault>;
  readonly oracles?: TraceOraclesProvider<Init, Param, Fault>;
  readonly timeoutMs?: number;
  readonly stepTimeoutMs?: number;
  readonly oracleTimeoutMs?: number;
  readonly signal?: AbortSignal;
}
