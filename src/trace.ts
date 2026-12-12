export {
  DEFAULT_MAX_TRACE_STEPS,
  faultLookupKey,
  normalizeTraceFaults,
  parseTrace,
} from './trace/schema.js';
export type {
  JsonArray,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  ParseTraceOptions,
  Trace,
  TraceFault,
  TraceFaultItem,
  TraceStep,
  TraceStepKind,
} from './trace/schema.js';

export {
  diffStates,
  formatTraceFailure,
  sanitizeFailure,
  sanitizeUrl,
} from './trace/diagnostics.js';
export type {
  CompletedTraceStep,
  TraceFailurePhase,
  TraceFieldDiff,
  TraceFieldDiffReason,
  TraceReplayFailure,
} from './trace/diagnostics.js';

export {
  ActorSessionPool,
  DEFAULT_ACTOR_ID,
} from './replay/actor-pool.js';
export type {
  ActorBrowserOptions,
  ActorSession,
  ActorSessionPoolMode,
  ActorSessionPoolOptions,
  FixedMapActorPoolOptions,
  IsolatedContextActorPoolOptions,
  SharedContextActorPoolOptions,
  SinglePageActorPoolOptions,
} from './replay/actor-pool.js';

export {
  createFaultScope,
  TraceFaultScope,
} from './trace/fault-scope.js';
export type {
  FaultCleanupError,
  FaultCleanupResult,
  FaultScope,
  NativeRouteInstallCommand,
  RouteHandler,
  RouteUrlMatcher,
} from './trace/fault-scope.js';

export { replayTrace } from './trace/runner.js';
export type {
  TraceActionContext,
  TraceActionHandler,
  TraceActorResolver,
  TraceEnvironmentContext,
  TraceEnvironmentHandler,
  TraceFaultCleanup,
  TraceFaultContext,
  TraceFaultHandler,
  TraceObserveFn,
  TraceOracleContext,
  TraceOracleVerdict,
  TraceReplayAdapter,
  TraceReplayAdapterBase,
  TraceReplayFailed,
  TraceReplayOptions,
  TraceReplayResult,
  TraceReplaySuccess,
  TraceSetupContext,
  TraceVerifyFn,
  UnverifiedTraceReplayAdapter,
} from './trace/runner.js';
