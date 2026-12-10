import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inputBindings } from './actions.js';
import { flattenInputs, inputAction } from './bindings.js';
import { normalizeTextForCache, normalizeURLForCache, normalizedCacheKey, type CacheNormalizeOptions } from './cache-key.js';
import type { Captured } from './observation.js';
import type { DecisionEngine, DecisionRequest } from './decision.js';
import type { ActionKind, ActionPlan, ActResult, ElementInfo, GroundedAction, RunHostLike, RunOptions, RunResult, RunVerification, Snapshot } from './types.js';

export interface SemanticLocatorSpec {
  frame: number;
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  fieldName?: string;
  formName?: string;
  /** Normalized surrounding context (dynamic dates/UUIDs/tokens stripped). */
  context?: string;
}

export interface TrajectoryStep {
  route: string;
  /** Passive normalized structural fingerprint (route + headings + form field names) to prevent wrong-page clicks. */
  fingerprint?: string;
  kind: ActionKind;
  locator?: SemanticLocatorSpec;
  /** Input path from options.values (e.g. '/customer/email') or quoted_N key. Never stores private literals. */
  valueKey?: string;
  option?: { label: string; value: string };
  options?: { label: string; value: string }[];
  key?: 'Enter';
  direction?: 'up' | 'down';
}

export interface TrajectoryRecord {
  version: 1;
  key: string;
  instruction: string;
  startRoute: string;
  steps: TrajectoryStep[];
  recordedAt: string;
}

export interface TrajectoryStore {
  get(key: string): Promise<TrajectoryRecord | undefined> | TrajectoryRecord | undefined;
  set(key: string, record: TrajectoryRecord): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
}

export class MemoryTrajectoryStore implements TrajectoryStore {
  private readonly records = new Map<string, TrajectoryRecord>();
  get(key: string): TrajectoryRecord | undefined {
    const rec = this.records.get(key);
    return rec ? structuredClone(rec) : undefined;
  }
  set(key: string, record: TrajectoryRecord): void {
    this.records.set(key, structuredClone(record));
  }
  delete(key: string): void {
    this.records.delete(key);
  }
  get size(): number { return this.records.size; }
}

export class JsonFileTrajectoryStore implements TrajectoryStore {
  private records: Record<string, TrajectoryRecord>;
  constructor(private readonly filePath: string) {
    try { this.records = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, TrajectoryRecord>; }
    catch { this.records = {}; }
  }
  get(key: string): TrajectoryRecord | undefined {
    const rec = this.records[key];
    return rec ? structuredClone(rec) : undefined;
  }
  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(this.records, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }
  set(key: string, record: TrajectoryRecord): void {
    try { this.records = { ...(JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, TrajectoryRecord>), ...this.records }; }
    catch { /* fresh file */ }
    this.records[key] = structuredClone(record);
    this.persist();
  }
  delete(key: string): void {
    delete this.records[key];
    this.persist();
  }
}

export function pageFingerprint(snapshot: Snapshot, normalizeOptions?: CacheNormalizeOptions): string {
  const route = normalizeURLForCache(snapshot.url, normalizeOptions);
  const headings = snapshot.texts
    .filter(t => t.role === 'heading')
    .slice(0, 8)
    .map(t => normalizeTextForCache(t.text, normalizeOptions));
  const fields = [...new Set(snapshot.elements.map(e => e.fieldName).filter((n): n is string => Boolean(n)))].sort().slice(0, 24);
  return normalizedCacheKey({ route, headings, fields }, normalizeOptions);
}

export function actTrajectoryKeyFor(
  instruction: string,
  startURL: string,
  valueKeys: string[],
  normalizeOptions?: CacheNormalizeOptions,
): string {
  return normalizedCacheKey(
    {
      kind: 'act',
      instruction: normalizeTextForCache(instruction, normalizeOptions),
      startRoute: normalizeURLForCache(startURL, normalizeOptions),
      valueKeys: [...valueKeys].sort(),
    },
    normalizeOptions,
  );
}

export function trajectoryKeyFor(
  instruction: string,
  startURL: string,
  options: RunOptions,
  normalizeOptions?: CacheNormalizeOptions,
): string {
  const inputPaths = options.values ? flattenInputs(options.values).map(i => i.path) : [];
  return normalizedCacheKey(
    {
      instruction: normalizeTextForCache(instruction, normalizeOptions),
      startRoute: normalizeURLForCache(startURL, normalizeOptions),
      inputPaths,
    },
    normalizeOptions,
  );
}

export function extractTrajectory(
  key: string,
  instruction: string,
  startURL: string,
  steps: ActResult[],
  normalizeOptions?: CacheNormalizeOptions,
): TrajectoryRecord {
  const recorded: TrajectoryStep[] = [];
  for (const step of steps) {
    const action = step.plan.action;
    const target = action.target;
    recorded.push({
      route: normalizeURLForCache(step.url, normalizeOptions),
      kind: action.kind,
      ...(target
        ? {
            locator: {
              frame: target.frame,
              role: target.role,
              name: normalizeTextForCache(target.name, normalizeOptions),
              tag: target.tag,
              ...(target.inputType ? { inputType: target.inputType } : {}),
              ...(target.fieldName ? { fieldName: target.fieldName } : {}),
              ...(target.formName ? { formName: normalizeTextForCache(target.formName, normalizeOptions) } : {}),
              ...(target.context ? { context: normalizeTextForCache(target.context, normalizeOptions) } : {}),
            },
          }
        : {}),
      ...(action.valueKey !== undefined ? { valueKey: action.valueKey } : {}),
      ...(action.option ? { option: { label: action.option.label, value: action.option.value } } : {}),
      ...(action.optionIndices?.length && target?.options ? { options: action.optionIndices.map(idx => target.options!.find(o => o.index === idx)).filter((o): o is NonNullable<typeof o> => Boolean(o)).map(o => ({ label: o.label, value: o.value })) } : {}),
      ...(action.key ? { key: action.key } : {}),
      ...(action.direction ? { direction: action.direction } : {}),
    });
  }
  return {
    version: 1,
    key,
    instruction,
    startRoute: normalizeURLForCache(startURL, normalizeOptions),
    steps: recorded,
    recordedAt: new Date().toISOString(),
  };
}

/**
 * Resolves a semantic locator against the current live Snapshot without CSS selectors or LLM calls.
 * Returns undefined if zero or multiple ambiguous elements match (triggering safe LLM fallback).
 */
export function matchSemanticElement(
  snapshot: Snapshot,
  spec: SemanticLocatorSpec,
  normalizeOptions?: CacheNormalizeOptions,
): ElementInfo | undefined {
  const enabled = snapshot.elements.filter(el => !el.disabled && el.frame === spec.frame);
  const norm = (s: string | undefined) => normalizeTextForCache(s ?? '', normalizeOptions);

  const filters: ((el: ElementInfo) => boolean)[] = [
    el => el.role === spec.role && norm(el.name) === spec.name && el.tag === spec.tag && (el.fieldName ?? '') === (spec.fieldName ?? '') && (el.inputType ?? '') === (spec.inputType ?? '') && norm(el.formName) === (spec.formName ?? ''),
    el => el.role === spec.role && norm(el.name) === spec.name && el.tag === spec.tag && (el.fieldName ?? '') === (spec.fieldName ?? ''),
    el => el.role === spec.role && norm(el.name) === spec.name && el.tag === spec.tag && norm(el.context) === (spec.context ?? ''),
    el => el.role === spec.role && norm(el.name) === spec.name && el.tag === spec.tag,
    el => Boolean(spec.fieldName) && el.tag === spec.tag && el.fieldName === spec.fieldName && (el.inputType ?? '') === (spec.inputType ?? ''),
    el => Boolean(spec.name) && el.role === spec.role && norm(el.name) === spec.name,
    // Tolerate dynamic numeric counters in labels (e.g. "Save (3 items)" vs "Save (7 items)") only when unique.
    el => {
      if (!spec.name) return false;
      const numNorm = (v: string) => norm(v).replace(/\b\d+\b/g, '<n>');
      return el.role === spec.role && el.tag === spec.tag && numNorm(el.name) === numNorm(spec.name);
    },
  ];

  for (const predicate of filters) {
    const matches = enabled.filter(predicate);
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

function buildReplayAction(
  step: TrajectoryStep,
  target: ElementInfo | undefined,
  inputsMap: Map<string, ReturnType<typeof flattenInputs>[number]>,
  quotedValues: Record<string, string>,
): { action: GroundedAction; values: Record<string, string> } | undefined {
  if (step.kind === 'scroll') {
    return { action: { kind: 'scroll', direction: step.direction ?? 'down' }, values: {} };
  }
  if (!target) return undefined;

  if (step.valueKey !== undefined && inputsMap.has(step.valueKey)) {
    const binding = inputsMap.get(step.valueKey)!;
    const op = inputAction(binding, target);
    if (!op) return undefined;
    return {
      action: op.action,
      values: op.value !== undefined ? { [step.valueKey]: op.value } : {},
    };
  }

  if (step.kind === 'fill') {
    if (step.valueKey === undefined || !Object.hasOwn(quotedValues, step.valueKey)) return undefined;
    return { action: { kind: 'fill', target, valueKey: step.valueKey }, values: { [step.valueKey]: quotedValues[step.valueKey]! } };
  }
  if (step.kind === 'select' || step.kind === 'deselect') {
    if (!target.options) return undefined;
    if (step.options?.length) {
      const indices: number[] = [];
      for (const wanted of step.options) {
        const m = target.options.find(o => !o.disabled && (o.label === wanted.label || o.value === wanted.value));
        if (!m) return undefined;
        indices.push(m.index);
      }
      return { action: { kind: step.kind, target, optionIndices: indices }, values: {} };
    }
    if (!step.option) return undefined;
    const match = target.options.find(o => !o.disabled && (o.label === step.option!.label || o.value === step.option!.value));
    if (!match) return undefined;
    return {
      action: { kind: step.kind, target, option: { index: match.index, label: match.label, value: match.value } },
      values: {},
    };
  }
  if (step.kind === 'press') {
    return { action: { kind: 'press', target, key: step.key ?? 'Enter' }, values: {} };
  }
  if (step.kind === 'click' || step.kind === 'hover' || step.kind === 'check' || step.kind === 'uncheck') {
    return { action: { kind: step.kind, target }, values: {} };
  }
  return undefined;
}

export interface TrajectoryRepairOptions {
  /** Decision engine used for single-step lightweight self-healing when one locator drifts (defaults to the browser engine). */
  engine?: DecisionEngine;
  /** Minimum calibrated confidence required to accept a single-step repair (default 0.85). */
  minConfidence?: number;
}

function compatibleForStep(el: ElementInfo, step: TrajectoryStep): boolean {
  if (el.disabled) return false;
  if (step.kind === 'fill') return el.fillable && !el.readOnly;
  if (step.kind === 'select' || step.kind === 'deselect') return el.tag === 'select';
  if (step.kind === 'check' || step.kind === 'uncheck') return ['checkbox', 'radio', 'switch'].includes(el.role);
  return true;
}

/**
 * Lightweight 1-question self-healing for a drifted semantic locator during trajectory replay.
 * Uses a fast Decision model to pick the renamed/moved equivalent among compatible live elements
 * (~200ms) so the remaining trajectory steps continue replaying with zero LLM calls.
 */
async function repairStepTarget(
  snapshot: Snapshot,
  step: TrajectoryStep,
  instruction: string,
  repairEngine: DecisionEngine,
  minConfidence: number,
  signal: AbortSignal,
): Promise<{ element: ElementInfo; confidence: number; usage?: { input_tokens: number; output_tokens: number }; elapsedMs?: number } | undefined> {
  if (!step.locator) return undefined;
  const candidates = snapshot.elements.filter(el => el.frame === step.locator!.frame && compatibleForStep(el, step));
  if (!candidates.length || candidates.length > 64) return undefined;

  const criteria: DecisionRequest['questions'][string]['criteria'] = {
    __none__: 'No observed control on this page corresponds to the original step target.',
    __ambiguous__: 'Multiple controls are indistinguishable.',
  };
  const byId = new Map<string, ElementInfo>();
  for (const [idx, el] of candidates.entries()) {
    const cid = `c${idx}`;
    byId.set(cid, el);
    criteria[cid] = {
      role: el.role,
      name: el.name,
      tag: el.tag,
      ...(el.inputType ? { inputType: el.inputType } : {}),
      ...(el.fieldName ? { fieldName: el.fieldName } : {}),
      ...(el.formName ? { formName: el.formName } : {}),
      ...(el.context ? { context: el.context.slice(0, 200) } : {}),
    };
  }
  const request: DecisionRequest = {
    state: JSON.parse(JSON.stringify({
      task: instruction,
      originalStep: { kind: step.kind, route: step.route, locator: step.locator },
      page: { url: snapshot.url, title: snapshot.title },
    })) as DecisionRequest['state'],
    questions: {
      repair_target: {
        type: 'choice',
        instructions: 'A recorded UI step no longer matched verbatim due to a label or layout change. Select the single current control that is the equivalent of originalStep.locator for this task. Choose __none__ if absent or __ambiguous__ if uncertain.',
        criteria,
      },
    },
  };
  try {
    const res = await repairEngine.decide(request, { signal, maxRetries: 0 });
    const ans = res.answers.repair_target;
    if (!ans || ans.choice === '__none__' || ans.choice === '__ambiguous__' || ans.confidence < minConfidence) return undefined;
    const matched = byId.get(ans.choice);
    if (!matched) return undefined;
    return { element: matched, confidence: ans.confidence, usage: res.usage, elapsedMs: res.elapsedMs };
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}

export interface HealEvent {
  stepIndex: number;
  kind: ActionKind;
  before: SemanticLocatorSpec;
  after: { role: string; name: string; tag: string; fieldName?: string; formName?: string };
  confidence: number;
  playwrightPatch: { before: string; after: string };
}

function formatLocatorPatch(spec: { role?: string; name?: string; tag?: string; fieldName?: string }): string {
  const q = (s: string) => JSON.stringify(s);
  if (spec.role && spec.name) return `page.getByRole(${q(spec.role)}, { name: ${q(spec.name)}, exact: true })`;
  if (spec.fieldName) return `page.locator(${q(`[name=${JSON.stringify(spec.fieldName)}]`)})`;
  if (spec.role) return `page.getByRole(${q(spec.role)})`;
  return `page.locator(${q(spec.tag || "*")})`;
}

interface ReplayAttemptBase {
  steps: ActResult[];
  appliedInputPaths: string[];
  repairedSteps: number;
  heals: HealEvent[];
  repairUsage: { requests: number; inputTokens: number; outputTokens: number; providerMs: number };
}

export type ReplayAttemptResult =
  | (ReplayAttemptBase & { status: 'verified'; verification: RunVerification })
  | (ReplayAttemptBase & { status: 'unverified' })
  | (ReplayAttemptBase & { status: 'failed'; failedStepIndex: number });

/**
 * Replays a recorded semantic trajectory with zero LLM calls.
 * Stops cleanly at the first step whose semantic target cannot be uniquely resolved or executed,
 * allowing the caller to fall back to the LLM runner from that exact live browser state.
 */
export async function attemptTrajectoryReplay(
  host: RunHostLike,
  record: TrajectoryRecord,
  instruction: string,
  options: RunOptions,
  normalizeOptions?: CacheNormalizeOptions,
  repair?: TrajectoryRepairOptions,
): Promise<ReplayAttemptResult> {
  const inputs = options.values ? flattenInputs(options.values) : [];
  const inputsMap = new Map(inputs.map(input => [input.path, input]));
  const quoted = inputs.length ? {} : inputBindings(instruction).values;
  const settleMs = Math.max(500, Math.min(options.settleTimeoutMs ?? 2000, 10_000));
  const replayedSteps: ActResult[] = [];
  const appliedInputPaths = new Set<string>();
  let repairedSteps = 0;
  const heals: HealEvent[] = [];
  const repairUsage = { requests: 0, inputTokens: 0, outputTokens: 0, providerMs: 0 };
  const fail = (failedStepIndex: number): ReplayAttemptResult => ({ status: 'failed', steps: replayedSteps, appliedInputPaths: [...appliedInputPaths], repairedSteps, heals, repairUsage, failedStepIndex });
  const captures = new Set<Captured>();

  let reusableCapture: Captured | undefined;
  const formInputKinds = new Set<ActionKind>(['fill', 'check', 'uncheck', 'select', 'deselect']);
  try {
    for (let i = 0; i < record.steps.length; i++) {
      host.operation().signal.throwIfAborted();
      const step = record.steps[i]!;
      let captured: Captured | undefined;
      let target: ElementInfo | undefined;
      const deadline = performance.now() + settleMs;
      const pollIntervals = [25, 40, 60, 100];

      // Fast-path: reuse previous snapshot across consecutive form-input steps on the same route (10 fields -> 1 DOM scan).
      if (reusableCapture && step.locator && formInputKinds.has(step.kind)) {
        const cachedRoute = normalizeURLForCache(reusableCapture.data.url, normalizeOptions);
        if (!step.route || cachedRoute === step.route) {
          const hit = matchSemanticElement(reusableCapture.data, step.locator, normalizeOptions);
          if (hit) {
            captured = reusableCapture;
            target = hit;
          }
        }
      }

      if (!captured) {
        for (let pollAttempt = 0; ; pollAttempt++) {
          host.operation().signal.throwIfAborted();
          captured = await host.capture();
          captures.add(captured);
          if (!step.locator) break;
          const currentRoute = normalizeURLForCache(captured.data.url, normalizeOptions);
          const routeMatches = !step.route || currentRoute === step.route;
          if (routeMatches) {
            target = matchSemanticElement(captured.data, step.locator, normalizeOptions);
            if (target) break;
          }
          if (performance.now() >= deadline) break;
          const waitMs = pollIntervals[Math.min(pollAttempt, pollIntervals.length - 1)]!;
          await delay(Math.min(waitMs, Math.max(10, deadline - performance.now())), undefined, { signal: host.operation().signal });
        }
      }

      if (!captured) return fail(i);
      let stepConfidence = 1;
      let stepModel = 'trajectory-replay';
      if (step.locator && !target && repair?.engine) {
        const repaired = await repairStepTarget(captured.data, step, instruction, repair.engine, repair.minConfidence ?? 0.85, host.operation().signal);
        if (repaired) {
          target = repaired.element;
          stepConfidence = repaired.confidence;
          stepModel = 'trajectory-repair';
          repairedSteps++;
          heals.push({
            stepIndex: i,
            kind: step.kind,
            before: step.locator,
            after: {
              role: repaired.element.role,
              name: repaired.element.name,
              tag: repaired.element.tag,
              ...(repaired.element.fieldName ? { fieldName: repaired.element.fieldName } : {}),
              ...(repaired.element.formName ? { formName: repaired.element.formName } : {}),
            },
            confidence: repaired.confidence,
            playwrightPatch: {
              before: formatLocatorPatch(step.locator),
              after: formatLocatorPatch(repaired.element),
            },
          });
          repairUsage.requests++;
          repairUsage.inputTokens += repaired.usage?.input_tokens ?? 0;
          repairUsage.outputTokens += repaired.usage?.output_tokens ?? 0;
          repairUsage.providerMs += repaired.elapsedMs ?? 0;
        }
      }
      if (step.locator && !target) return fail(i);

      const built = buildReplayAction(step, target, inputsMap, quoted);
      if (!built) return fail(i);

      const plan: ActionPlan = {
        id: randomUUID(),
        snapshotId: captured.data.id,
        action: built.action,
        confidence: stepConfidence,
        decision: { model: stepModel, usage: { input_tokens: 0, output_tokens: 0 }, elapsedMs: 0 },
      };

      try {
        const result = await host.perform(plan, captured, built.values, () => undefined);
        replayedSteps.push(result);
        reusableCapture = formInputKinds.has(step.kind) ? captured : undefined;
        if (step.valueKey !== undefined && inputsMap.has(step.valueKey)) appliedInputPaths.add(step.valueKey);
        if (result.status === 'dialog') {
          return fail(i);
        }
      } catch {
        return fail(i);
      }
    }

    // Require a deterministic caller oracle (until or expect) and all supplied inputs applied to verify completion.
    const hasOracle = Boolean(options.until || options.expect);
    if (!hasOracle) {
      return { status: 'unverified', steps: replayedSteps, appliedInputPaths: [...appliedInputPaths], repairedSteps, heals, repairUsage };
    }
    if (inputs.some(input => !appliedInputPaths.has(input.path))) {
      return fail(record.steps.length);
    }
    const verifyDeadline = performance.now() + settleMs;
    if (options.until) {
      for (;;) {
        host.operation().signal.throwIfAborted();
        const ok = await options.until(host.page(), host.operation());
        if (ok === true) break;
        if (performance.now() >= verifyDeadline) return fail(record.steps.length);
        await delay(Math.min(35, Math.max(10, verifyDeadline - performance.now())), undefined, { signal: host.operation().signal });
      }
    }
    if (options.expect) {
      const conditions = Array.isArray(options.expect) ? options.expect : [options.expect];
      try {
        for (const cond of conditions) await host.assert(cond);
      } catch {
        return fail(record.steps.length);
      }
    }

    const verification: RunVerification = {
      source: 'caller',
      basis: options.until ? 'condition' : 'assertion',
      readback: [],
      unobserved: inputs.map(i => i.path),
    };
    return { status: 'verified', verification, steps: replayedSteps, appliedInputPaths: [...appliedInputPaths], repairedSteps, heals, repairUsage };
  } finally {
    await Promise.allSettled([...captures].map(c => c.dispose()));
  }
}

export function buildReplayedRunResult(
  key: string,
  steps: ActResult[],
  options: RunOptions,
  verification: RunVerification,
  appliedInputPaths: string[],
  replayMs = 0,
  repairedSteps = 0,
  repairUsage = { requests: 0, inputTokens: 0, outputTokens: 0, providerMs: 0 },
  heals: HealEvent[] = [],
): RunResult {
  const inputs = options.values ? flattenInputs(options.values) : [];
  const applied = new Set(appliedInputPaths);
  const readback = new Set(verification.readback);
  const wasHealed = repairedSteps > 0 || heals.length > 0;
  const verifiedReason = verification.basis === 'ui-readback' ? 'ui-readback' : 'verified';
  return {
    status: wasHealed && options.strictHeal ? 'healed' : 'complete',
    reason: wasHealed && options.strictHeal ? 'self-healed' : verifiedReason,
    steps,
    inputs: inputs.map(i => ({ path: i.path, applied: applied.has(i.path), readback: readback.has(i.path) })),
    effects: steps.map(s => ({ id: s.plan.id, kind: s.plan.action.kind === 'fill' ? 'input' : 'advance', status: 'observed' })),
    usage: {
      requests: repairUsage.requests,
      questions: repairUsage.requests,
      serialDecisionDepth: repairUsage.requests,
      inputTokens: repairUsage.inputTokens,
      outputTokens: repairUsage.outputTokens,
      providerMs: repairUsage.providerMs,
    },
    replay: { hit: true, replayedSteps: steps.length - repairedSteps, repairedSteps, fallbackSteps: 0, key, verdict: wasHealed ? 'healed' : 'pass', ...(heals.length ? { heals } : {}) },
    timings: { totalMs: Math.round(replayMs), observationMs: 0, providerMs: Math.round(repairUsage.providerMs), actionMs: Math.round(Math.max(0, replayMs - repairUsage.providerMs)), waitMs: 0, replayMs: Math.round(replayMs) },
    verification,
  };
}
