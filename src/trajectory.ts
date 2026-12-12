import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { inputBindings } from './actions.js';
import { flattenInputs, inputAction } from './bindings.js';
import { normalizeTextForCache, normalizeURLForCache, normalizedCacheKey, type CacheNormalizeOptions } from './cache-key.js';
import { redactString } from './redact.js';
import { resolveOwnedComboboxOption, type Captured } from './observation.js';
import type { ActionKind, ActionPlan, ActResult, ElementInfo, GroundedAction, RunHostLike, RunOptions, RunResult, RunVerification, Snapshot } from './types.js';
import { formatLocatorPatch, repairStepTarget, type HealEvent, type TrajectoryRepairOptions } from './trajectory/repair.js';
import {
  MemoryTrajectoryStore,
  type SemanticLocatorSpec,
  type TrajectoryRecord,
  type TrajectoryStep,
  type TrajectoryStore,
} from './trajectory/store.js';

export {
  MemoryTrajectoryStore,
  type HealEvent,
  type SemanticLocatorSpec,
  type TrajectoryRecord,
  type TrajectoryRepairOptions,
  type TrajectoryStep,
  type TrajectoryStore,
};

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
              name: redactString(normalizeTextForCache(target.name, normalizeOptions)),
              tag: target.tag,
              ...(target.inputType ? { inputType: target.inputType } : {}),
              ...(target.fieldName ? { fieldName: redactString(target.fieldName) } : {}),
              ...(target.formName ? { formName: redactString(normalizeTextForCache(target.formName, normalizeOptions)) } : {}),
              ...(target.context ? { context: redactString(normalizeTextForCache(target.context, normalizeOptions)) } : {}),
            },
          }
        : {}),
      ...(action.valueKey !== undefined ? { valueKey: action.valueKey } : {}),
      ...(action.option ? { option: { label: redactString(action.option.label), value: redactString(action.option.value) } } : {}),
      ...(action.optionIndices?.length && target?.options ? { options: action.optionIndices.map(idx => target.options!.find(o => o.index === idx)).filter((o): o is NonNullable<typeof o> => Boolean(o)).map(o => ({ label: redactString(o.label), value: redactString(o.value) })) } : {}),
      ...(action.key ? { key: action.key } : {}),
      ...(action.direction ? { direction: action.direction } : {}),
    });
  }
  return {
    version: 1,
    key,
    instruction: redactString(instruction),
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

const normalizeOptionLabel = (value: string) => value.replace(/\s+/g, ' ').trim();

async function matchBoundOptionElement(
  captured: Captured,
  step: TrajectoryStep,
  wanted: string,
  ownerLocator: SemanticLocatorSpec | undefined,
  normalizeOptions?: CacheNormalizeOptions,
): Promise<{ target: ElementInfo; ownerId?: string } | undefined> {
  if (ownerLocator) {
    const ownerInfo = matchSemanticElement(captured.data, ownerLocator, normalizeOptions);
    const ownerRef = ownerInfo ? captured.refs.get(ownerInfo.id) : undefined;
    if (ownerRef) {
      const owned = await resolveOwnedComboboxOption(captured, ownerRef, wanted);
      return owned ? { target: owned, ownerId: ownerRef.info.id } : undefined;
    }
  }
  const normalizedWanted = normalizeOptionLabel(wanted);
  const matches = captured.data.elements.filter(
    el => !el.disabled && el.frame === step.locator!.frame && el.role === 'option' && normalizeOptionLabel(el.name) === normalizedWanted,
  );
  return matches.length === 1 ? { target: matches[0]! } : undefined;
}

function buildReplayAction(
  step: TrajectoryStep,
  target: ElementInfo | undefined,
  inputsMap: Map<string, ReturnType<typeof flattenInputs>[number]>,
  quotedValues: Record<string, string>,
  ownerId?: string,
): { action: GroundedAction; values: Record<string, string> } | undefined {
  if (step.kind === 'scroll') {
    return { action: { kind: 'scroll', direction: step.direction ?? 'down' }, values: {} };
  }
  if (!target) return undefined;

  if (step.valueKey !== undefined && inputsMap.has(step.valueKey)) {
    const binding = inputsMap.get(step.valueKey)!;
    if (step.kind === 'click' && target.role === 'option') {
      if (typeof binding.value !== 'string' || !binding.value.trim()) return undefined;
      return {
        action: { kind: 'click', target, valueKey: step.valueKey, ...(ownerId ? { ownerId } : {}) },
        values: {},
      };
    }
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
  const comboboxOwners = new Map<string, SemanticLocatorSpec>();
  const formInputKinds = new Set<ActionKind>(['fill', 'check', 'uncheck', 'select', 'deselect']);
  try {
    for (let i = 0; i < record.steps.length; i++) {
      host.operation().signal.throwIfAborted();
      const step = record.steps[i]!;
      let captured: Captured | undefined;
      let target: ElementInfo | undefined;
      let ownerId: string | undefined;
      const boundOptionBinding =
        step.kind === 'click' && step.locator?.role === 'option' && step.valueKey !== undefined
          ? inputsMap.get(step.valueKey)
          : undefined;
      const boundOptionValue =
        boundOptionBinding && typeof boundOptionBinding.value === 'string' && boundOptionBinding.value.trim()
          ? boundOptionBinding.value
          : undefined;
      if (boundOptionBinding && !boundOptionValue) return fail(i);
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
            if (boundOptionValue !== undefined) {
              const matched = await matchBoundOptionElement(
                captured,
                step,
                boundOptionValue,
                comboboxOwners.get(step.valueKey!),
                normalizeOptions,
              );
              if (matched) {
                target = matched.target;
                ownerId = matched.ownerId;
                break;
              }
            } else {
              target = matchSemanticElement(captured.data, step.locator, normalizeOptions);
              if (target) break;
            }
          }
          if (performance.now() >= deadline) break;
          const waitMs = pollIntervals[Math.min(pollAttempt, pollIntervals.length - 1)]!;
          await delay(Math.min(waitMs, Math.max(10, deadline - performance.now())), undefined, { signal: host.operation().signal });
        }
      }

      if (!captured) return fail(i);
      let stepConfidence = 1;
      let stepModel = 'trajectory-replay';
      if (step.locator && !target && !boundOptionBinding && repair?.engine) {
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

      const built = buildReplayAction(step, target, inputsMap, quoted, ownerId);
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
        reusableCapture = formInputKinds.has(step.kind) && target?.role !== 'combobox' ? captured : undefined;
        if (target?.role === 'combobox' && step.locator && step.valueKey !== undefined) {
          comboboxOwners.set(step.valueKey, step.locator);
        }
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
