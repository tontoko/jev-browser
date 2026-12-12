import { installNodeRuntime } from './browser/node-runtime.js';
installNodeRuntime();

export { JevBrowser } from './browser.js';
export { JevDecisionEngine } from './decision.js';
export { OpenAIDecisionEngine, createDecisionEngine } from './openai-decision.js';
export type { OpenAIDecisionOptions } from './openai-decision.js';
export type { DecisionChoiceQuestion, DecisionEngine, DecisionFetch, DecisionJson, DecisionRequest, DecisionResult, DecisionState, DecisionUsage, JevOptions } from './decision.js';
export { BrowserError } from './errors.js';
export type { BrowserErrorCode, BrowserErrorOptions } from './errors.js';
export { screenSchema } from './screen.js';
export type { ScreenRequest, ScreenResult, ScreenFrame, ScreenFailureReason } from './screen.js';
export type * from './types.js';

export type { NativeCommand, NativeName } from './native-schemas.js';
export { SystemOneScreenJudge, judgeFromScreen } from './screen-judge.js';
export type { ScreenJudge, ScreenJudgeOptions, ScreenJudgeInput, ScreenJudgeItem, ScreenJudgeRequest, ScreenJudgeResult } from './screen-judge.js';
export { ChatCompletionsImageUnderstanding, decideFromScreen } from './image-understanding.js';
export type { VisualObservation, ImageDescription, ImageUnderstanding, ImageUnderstandingOptions, VisualEvidence, VisualDecisionResult, ScreenDecideRequest } from './image-understanding.js';
export { normalizeURLForCache, normalizeTextForCache, normalizeValueForCache, normalizedCacheKey, MemoryDecisionCache, CachedDecisionEngine } from './cache-key.js';
export type { CacheNormalizer, CacheNormalizeOptions, DecisionCacheStore } from './cache-key.js';
export { buildFrameDescriptor, normalizeFrameDescriptor, resolveFrameIndex } from './frame-identity.js';
export type { FrameDescriptor } from './frame-identity.js';
export { MemoryTrajectoryStore, trajectoryKeyFor, extractTrajectory, matchSemanticElement } from './trajectory.js';
export type { SemanticLocatorSpec, TrajectoryStep, TrajectoryRecord, TrajectoryStore } from './trajectory.js';
export { JsonFileDecisionCache, JsonFileTrajectoryStore } from './node-stores.js';
export { SqliteDecisionCache, SqliteTrajectoryStore, isSqlitePath } from './sqlite-store.js';
export { TieredDecisionEngine } from './tiered-decision.js';
export type { TieredDecisionOptions, TieredDecisionStats } from './tiered-decision.js';
export { exportPlaywrightCode } from './codegen.js';
export type { PlaywrightCodegenOptions } from './codegen.js';
export { diffSnapshots } from './snapshot-diff.js';
export type { SnapshotDiff, ElementChange } from './snapshot-diff.js';
export { renderRunReportHtml, writeRunReport } from './report.js';
export type { RunReportMeta } from './report.js';
export { pageFingerprint, actTrajectoryKeyFor } from './trajectory.js';
export { redactSecrets, redactString } from './redact.js';
export { formatCompactSnapshot, formatCompactDiff, formatCompactFindResults } from './compact.js';
export { gpuLaunchArgs, GPU_INSPECT_INIT_SCRIPT, inspectGpuInfo, inspectCanvas } from './gpu-lab.js';
export type { GpuMode, GpuInfoResult, CanvasInspectOptions, CanvasInspectResult } from './gpu-lab.js';
export { runDesignAudit, applyPreviewCss } from './design-audit.js';
export type { DesignIssue, DesignAuditSnapshot, DesignAuditResult, DesignAuditOptions, ViewportPreset, ColorSchemePreset } from './design-audit.js';
export { runPerfAudit } from './perf-audit.js';
export type { PerfAuditOptions, PerfAuditResult } from './perf-audit.js';
export { matchesAllowedDomain, loadSafetyPolicyFile, checkStorageStateFreshness, globToRegExp, evaluateSafetyPolicy } from './safety-policy.js';
export type { BlockedRequestRule, SafetyPolicy, BlockedPolicyEvent, StorageStateFreshness } from './safety-policy.js';
export type { HealEvent } from './trajectory.js';
export type { PerfBudgets, ServerTimingMetric } from './perf-audit.js';
export { ActorSessionPool, DEFAULT_ACTOR_ID } from './replay/actor-pool.js';
export type {
  ActorBrowserOptions,
  ActorSession,
  ActorSessionPoolMode,
  ActorSessionPoolOptions,
  FixedMapActorPoolOptions,
  IsolatedContextActorPoolOptions,
  ReplayStepContext,
  ReplayStepOutcome,
  ReplayTrace,
  ReplayTraceStep,
  SharedContextActorPoolOptions,
  SinglePageActorPoolOptions,
} from './replay/actor-pool.js';

