import type { Page, Locator, LaunchOptions, BrowserContextOptions } from 'playwright-core';
import type { NativeCommand } from './native-schemas.js';
import type { DecisionEngine, DecisionResult, JevOptions } from './decision.js';
import type { ImageUnderstanding, ImageUnderstandingOptions } from './image-understanding.js';
import type { ScreenJudge, ScreenJudgeOptions, ScreenJudgeRequest, ScreenJudgeResult } from './screen-judge.js';
import type { CacheNormalizeOptions } from './cache-key.js';
import type { HealEvent, TrajectoryStore } from './trajectory.js';
import type { BlockedPolicyEvent, SafetyPolicy } from './safety-policy.js';
import type { DesignAuditResult } from './design-audit.js';
import type { PerfAuditResult } from './perf-audit.js';
import type { Captured } from './observation.js';

export interface ElementConstraints {
  pattern?: string;
  min?: string;
  max?: string;
}
export interface ElementInfo {
  id: string;
  frame: number;
  role: string;
  name: string;
  context: string;
  tag: string;
  inputType: string;
  fieldName?: string;
  formId?: string;
  formName?: string;
  popup?: string;
  controls?: string[];
  expanded?: boolean;
  listboxId?: string;
  required?: boolean;
  disabled: boolean;
  readOnly: boolean;
  fillable: boolean;
  invalid?: boolean;
  validationMessage?: string;
  errorMessage?: string;
  constraints?: ElementConstraints;
  checked?: boolean | 'mixed';
  multiple?: boolean;
  filled?: boolean;
  options?: { index: number; label: string; value: string; selected: boolean; disabled: boolean }[];
}
export interface TextEvidence {
  attribute?: string;
  role: string;
  id: string;
  frame: number;
  text: string;
  context: string;
  value?: boolean;
  /** The displayed text exceeded 700 characters and `text` holds only its start: context, never copied or compared evidence. */
  truncated?: boolean;
}
export interface RecordEvidence { id: string; frame: number; context: string; textIds: string[]; parentId?: string; readOnly?: boolean }
export interface Snapshot {
  records?: RecordEvidence[];
  recordInventoryComplete?: boolean;
  busy?: boolean;
  id: string;
  url: string;
  title: string;
  elements: ElementInfo[];
  texts: TextEvidence[];
  truncated: boolean;
  truncatedElements: boolean;
  truncatedTexts: boolean;
  scroll: { y: number; maxY: number; height: number };
}
export type ActionKind = 'click' | 'fill' | 'check' | 'uncheck' | 'select' | 'deselect' | 'press' | 'scroll' | 'hover' | 'dialog';
export interface GroundedAction {
  kind: ActionKind;
  target?: ElementInfo;
  valueKey?: string;
  option?: { index: number; label: string; value: string };
  optionIndices?: number[];
  /** Internal staged choice; resolved to an observed option before execution. */
  deferred?: boolean;
  /** The actual combobox ref whose declared popup owns an option action. */
  ownerId?: string;
  dialog?: BrowserDialog;
  accept?: boolean;
  key?: 'Enter';
  direction?: 'up' | 'down';
}
export interface ActionPlan {
  id: string;
  snapshotId: string;
  action: GroundedAction;
  confidence: number;
  decision: Omit<DecisionResult, 'answers'>;
}
/** `pageId` names the tab that opened the dialog, matching `tabs` results; Jev always sets it. */
export interface BrowserDialog { id: number; type: string; message: string; defaultValue: string; pageId?: number }
export interface ValidationErrorInfo {
  name: string;
  fieldName?: string;
  tag: string;
  inputType?: string;
  validationMessage: string;
  errorMessage?: string;
  valueMissing?: boolean;
  customError?: boolean;
  ariaInvalid?: boolean;
}
export interface ActResult {
  status: 'executed' | 'dialog' | 'validation-blocked';
  plan: ActionPlan;
  url: string;
  dialog?: BrowserDialog;
  validationErrors?: ValidationErrorInfo[];
}
export interface OperationOptions {
  signal?: AbortSignal;
  /** CSS selector, or a current snapshot/semantic_locate ref (`r…_e…_…`, optionally `ref:`-prefixed), bounding observation. run/resume accept CSS only. */
  scope?: string;
  timeoutMs?: number;
  /** Per-call observation limits; they override the core limits for this call and are clamped to 1000 elements, 2000 texts and 2000 candidates. */
  maxElements?: number;
  maxTexts?: number;
  maxCandidates?: number;
  /** CSS selectors whose matching subtrees, including open shadow content, are left out of this call's observation. */
  exclude?: string[];
}
export interface SemanticLocateOptions extends OperationOptions { minConfidence?: number }
export interface SemanticEvidence { sourceId: string; frame: number; role: string; text: string; context: string; attribute?: string; value?: string | number | boolean }
export interface SemanticTarget { model?: string; models?: string[]; ref: string; snapshotId: string; confidence: number; evidence: SemanticEvidence }
export type SemanticChoice = 'equivalent' | 'different' | 'insufficient_evidence';
export type SemanticAssertionStatus = 'passed' | 'failed' | 'inconclusive';
export type SemanticLocatorProperty = 'text' | 'value' | 'checked' | 'attribute';
export interface SemanticLocatorActual { locator: Locator; property?: SemanticLocatorProperty; attribute?: string }
export type SemanticActual = SemanticTarget | { description: string } | { ref: string } | SemanticLocatorActual;
export interface SemanticComparisonRequest { actual: SemanticActual; expected: string; minConfidence?: number; minSourceConfidence?: number }
export interface SemanticCompareOptions extends OperationOptions { minConfidence?: number; minSourceConfidence?: number }
export interface SemanticUsage { requests: number; questions: number; serialDecisionDepth: number; inputTokens: number; outputTokens: number; providerMs: number; observationMs: number; verificationMs: number }
export interface SemanticFailure { results: SemanticComparisonResult[]; expected: string[] }
export interface SemanticComparisonResult { freshness?: 'snapshot' | 'verified' | 'changed'; currentEvidence?: SemanticEvidence; models?: string[]; status: SemanticAssertionStatus; choice: SemanticChoice; confidence: number; sourceConfidence: number; threshold: number; sourceThreshold: number; source: 'deterministic' | 'semantic'; evidence: SemanticEvidence; model?: string; usage: SemanticUsage }
export interface ExtractOptions extends OperationOptions { recordsScope?: string }
/** Remaining operation budget at callback entry. Awaited callbacks must honor signal. */
export interface OperationContext { readonly signal: AbortSignal; readonly timeoutMs: number }
export interface ActOptions extends OperationOptions { values?: Record<string, string>; trajectory?: RunOptions['trajectory'] }
export type RunValue = string | number | boolean | null | RunValue[] | { [key: string]: RunValue };
export type RunAssertion = Omit<Extract<NativeCommand, { command: 'assert' }>, 'command'>;
export interface NetworkExpectation {
  /** HTTP method to match (case-insensitive); omit to match any method. */
  method?: string;
  /** Substring or RegExp matched against the response URL. */
  url: string | RegExp;
  /** Expected HTTP status code or inclusive range (default 200..299). */
  status?: number | { min: number; max: number };
}
export interface RunOptions extends OperationOptions {
  values?: Record<string, RunValue>;
  /** Explicit disclosure permission and confidence threshold for native selection input paths. */
  semanticInputs?: Record<string, number>;
  expect?: RunAssertion | RunAssertion[];
  maxSteps?: number;
  maxDecisions?: number;
  /** Read-only provider retries per logical decision, 0..2. Browser effects are never replayed. */
  decisionRetries?: number;
  settleTimeoutMs?: number;
  /** Stop early after this many consecutive identical actions that produce no visible DOM change (default 3). */
  maxNoProgressSteps?: number;
  /** Must be a read-only, deterministic check. True is the only verified completion. */
  until?: (page: Page, operation: OperationContext) => Promise<boolean> | boolean;
  /** Optional semantic trajectory store for zero-LLM replay with optional 1-step Decision self-healing and automatic LLM recovery on DOM drift. */
  trajectory?: TrajectoryStore | { store: TrajectoryStore; normalize?: CacheNormalizeOptions; record?: boolean; selfHeal?: boolean; repairEngine?: DecisionEngine; minRepairConfidence?: number };
  /** Optional post-run parallel semantic audit (up to 64 checks in 1 Decision frontier) run after completion (including zero-LLM trajectory replay). */
  postAudit?: SemanticComparisonRequest[];
  /** Optional post-run itemized visual/screen judge (up to 64 checks in 1 request) run after completion. */
  postJudge?: ScreenJudgeRequest & { requireAllPass?: boolean };
  /** Optional network-response completion oracle(s) (e.g. POST /api/lessons 201) for instant verified completion. */
  expectNetwork?: NetworkExpectation | NetworkExpectation[];
  /** Always attach observed console error messages to RunResult (automatically attached on non-complete runs). */
  captureConsoleErrors?: boolean;
  /** When true, self-healed replays return status="healed" instead of "complete" so CI never silently treats UI drift as plain PASS. */
  strictHeal?: boolean;
  /** Optional post-run design audit preset (e.g. "mobile-one-hand") attached to RunResult.designAudit. */
  postAuditPreset?: "mobile-one-hand";
}
export interface RunReplayInfo { hit: boolean; replayedSteps: number; repairedSteps?: number; fallbackSteps: number; key: string; verdict?: 'pass' | 'healed'; heals?: HealEvent[] }
export interface RunTimings { totalMs: number; observationMs: number; providerMs: number; actionMs: number; waitMs: number; replayMs?: number }
export interface RunHostLike {
  page(): Page;
  capture(): Promise<Captured>;
  operation(): OperationContext;
  perform(plan: ActionPlan, captured: Captured, values: Record<string, string>, started: () => void): Promise<ActResult>;
  assert(condition: RunAssertion): Promise<void>;
}
export interface ResumeOptions extends OperationOptions { values?: Record<string, RunValue> }
export interface SelectionResolution { source: 'semantic'; model?: string; models?: string[]; confidence: number; threshold: number; options: { index: number; label: string; value: string }[] }
export interface RunBlocker {
  reason: 'semantic-permission-required' | 'no-match' | 'ambiguous' | 'low-confidence' | 'unsupported-selection' | 'missing-value' | 'validation';
  inputPath?: string;
  target?: { ref: string; name: string; role: string; frame: number };
  confidence?: number;
  threshold?: number;
  validationMessage?: string;
  errorMessage?: string;
}
export interface RunInput { path: string; applied: boolean; readback: boolean; target?: string; resolution?: SelectionResolution }
export interface RunEffect { id: string; kind: 'input' | 'advance' | 'commit'; status: 'attempted' | 'observed' | 'unknown'; input?: string }
export interface RunVerification { source: 'caller' | 'inferred'; basis: 'ui-readback' | 'assertion' | 'condition'; recordId?: string; readback: string[]; unobserved: string[]; semanticInputs?: string[] }
export interface GoalCheckpoint { id: string; effectId: string; verification: RunVerification; inputPaths: string[]; resultRecordId?: string }
export type RunReason = 'verified' | 'ui-readback' | 'self-healed' | 'model-complete' | 'no-match' | 'step-limit' | 'dialog' | 'ambiguous' | 'missing-input' | 'unresolved-input' | 'permission-required' | 'validation' | 'value-mismatch' | 'effect-unknown' | 'error' | 'observation-limit' | 'condition-unmet' | 'no-progress';
export interface GoalContinuation { id: string; reason: RunReason; pendingEffect?: 'commit' }
export interface RunResult {
  blockers?: RunBlocker[];
  regions?: {purpose:'act'|'readback';name:string;role:string;frame:number}[];
  inputs?: RunInput[];
  effects?: RunEffect[];
  verification?: RunVerification;
  checkpoints?: GoalCheckpoint[];
  continuation?: GoalContinuation;
  usage?: { requests: number; questions: number; serialDecisionDepth: number; inputTokens: number; outputTokens: number; providerMs: number };
  replay?: RunReplayInfo;
  timings?: RunTimings;
  audit?: SemanticComparisonResult[];
  judge?: ScreenJudgeResult;
  matchedNetwork?: { method: string; url: string; status: number }[];
  consoleErrors?: string[];
  designAudit?: DesignAuditResult;
  perfAudit?: PerfAuditResult;
  blockedPolicyEvents?: BlockedPolicyEvent[];
  status: 'complete' | 'healed' | 'unverified' | 'stopped';
  reason: RunReason;
  steps: ActResult[];
}
export type BrowserCommand = NativeCommand | { command: 'screen'; request: import('./screen.js').ScreenRequest };
export interface BrowserOptions extends JevOptions {
  page: Page;
  fileRoots?: string[];
  outputDir?: string;
  allowEvaluate?: boolean;
  /** Hold dialogs for handle_dialog and file choosers for file_upload between operations too. launch() defaults to true; a borrowed Page keeps Playwright's default handling outside Jev operations. */
  captureDialogs?: boolean;
  /** Restricts CLI/MCP/shared dispatch; direct caller Page access is still trusted. */
  screenOnly?: boolean;
  /** Requires screenOnly. A new tab the observed page opens (window.open, target="_blank") becomes the observed page instead of being
   * reported with SCREEN_POPUP_UNSUPPORTED and closed. The opener stays open in the background; when the followed tab closes, observation
   * returns to it. Results that switched pages carry `pageSwitched`. */
  screenFollowPopups?: boolean;
  allowCommand?: (command: BrowserCommand, operation: OperationContext) => boolean | Promise<boolean>;
  engine?: DecisionEngine;
  /** Optional JSON file path for normalized-key decision caching (also configurable via JEV_DECISION_CACHE_FILE). */
  decisionCacheFile?: string;
  /** Optional JSON file path for semantic trajectory replay across run() calls (also configurable via JEV_TRAJECTORY_FILE). */
  trajectoryFile?: string;
  /** Resource types to abort across the BrowserContext for faster headless/CI runs (e.g. image, font, media, stylesheet). */
  blockResources?: readonly BlockableResourceType[];
  /** Hostname allowlist (exact match or *.domain.tld). Blocks document navigation outside these hosts, redirect hops included on Chromium. */
  allowedDomains?: readonly string[];
  /** Preset Chromium GPU/WebGPU launch flags: auto, hardware (Vulkan), or swiftshader. */
  gpu?: "auto" | "hardware" | "swiftshader";
  /** Auto-install lightweight WebGL/WebGPU shader-error and draw-call telemetry hook on new documents. */
  gpuInspect?: boolean;
  /** Maximum age in ms for a saved storageState file before launch refuses stale auth reuse. */
  storageStateTtlMs?: number;
  /** Mechanical guardrails blocking unauthorized origins, forbidden URL patterns (e.g. checkout), and destructive requests (e.g. DELETE/account deletion POST). */
  safetyPolicy?: SafetyPolicy;
  /**
   * `allowedDomains` and `safetyPolicy` check every HTTP redirect hop before it leaves the browser on Chromium, and
   * refuse to run (`CONFIG`) on an engine that cannot pause hops (firefox, webkit) so a 302/307 never reaches a
   * blocked URL unverified. Set this to accept unverified redirects there: the policy then applies to requests
   * only, and a redirect from an allowed page is followed unchecked. CLI `--allow-unverified-redirects`.
   */
  allowUnverifiedRedirects?: boolean;
  /**
   * Opt-in image understanding for `screenDecide` (CLI/MCP `screen_decide`): an OpenAI-compatible Chat Completions
   * endpoint, or your own adapter. Screenshots go only to this endpoint and only when `screenDecide` is called.
   */
  vision?: ImageUnderstanding | ImageUnderstandingOptions;
  /**
   * Opt-in itemized screen judging for `screenJudge`: an image-capable System One-compatible endpoint (e.g. a Workers AI
   * run URL) or your own adapter. The screenshot and the requested page content go only to this endpoint, only when called.
   */
  judge?: ScreenJudge | ScreenJudgeOptions;
  maxElements?: number;
  maxTexts?: number;
  maxCandidates?: number;
  /** Deterministic authorization, independent of model confidence. */
  allowAction?: (plan: ActionPlan, operation: OperationContext) => boolean | Promise<boolean>;
}
export interface BrowserLaunchOptions extends Omit<BrowserOptions, 'page'> {
  headless?: boolean;
  launchOptions?: LaunchOptions;
  browser?: 'chromium' | 'firefox' | 'webkit';
  contextOptions?: BrowserContextOptions;
  storageState?: BrowserContextOptions['storageState'];
  userDataDir?: string;
  cdpEndpoint?: string;
  wsEndpoint?: string;
  /** Extra HTTP headers for CDP/WS connect (e.g. Cloudflare Browser Run Authorization). */
  cdpHeaders?: { [key: string]: string };
}
export interface ExtractResult<T> {
  data: T;
  evidence: Record<string, TextEvidence & { copiedValue: string | number | boolean }>;
  snapshotId: string;
  decision?: Omit<DecisionResult, 'answers'>;
  decisions?: Omit<DecisionResult, 'answers'>[];
}

export interface FindElementsQuery {
  role?: string;
  text?: string;
  tag?: string;
  fieldName?: string;
  inputType?: string;
  disabled?: boolean;
  limit?: number;
}
export interface FindElementsResult {
  url: string;
  title: string;
  total: number;
  elements: ElementInfo[];
}
export interface DiagnoseResult {
  url: string;
  title: string;
  readyState: string;
  counts: {
    elements: number;
    texts: number;
    frames: number;
    forms: number;
    inputs: number;
    buttons: number;
    links: number;
    iframes: number;
    dialogs: number;
  };
  modals: string[];
  headings: string[];
  activeElement: { tag: string; id: string; role: string; name: string } | null;
  consoleErrors: unknown[];
  consoleWarnings: number;
  failedRequests: unknown[];
  truncated: boolean;
  durationMs: number;
}

export type BlockableResourceType = "image" | "font" | "media" | "stylesheet" | "other";

export interface ReadPageResult {
  url: string;
  title: string;
  headings: string[];
  text: string;
  length: number;
  truncated: boolean;
}

export interface WebMcpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}
