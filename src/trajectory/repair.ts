import type { CacheNormalizeOptions } from '../cache-key.js';
import type { DecisionEngine, DecisionRequest } from '../decision.js';
import { resolveFrameIndex } from '../frame-identity.js';
import type { ActionKind, ElementInfo, Snapshot } from '../types.js';
import type { SemanticLocatorSpec, TrajectoryStep } from './store.js';

export interface TrajectoryRepairOptions {
  /** Decision engine used for single-step lightweight self-healing when one locator drifts (defaults to the browser engine). */
  engine?: DecisionEngine;
  /** Minimum calibrated confidence required to accept a single-step repair (default 0.85). */
  minConfidence?: number;
}

export interface HealEvent {
  stepIndex: number;
  kind: ActionKind;
  before: SemanticLocatorSpec;
  after: { role: string; name: string; tag: string; fieldName?: string; formName?: string };
  confidence: number;
  playwrightPatch: { before: string; after: string };
}

function compatibleForStep(el: ElementInfo, step: TrajectoryStep): boolean {
  if (el.disabled) return false;
  if (step.kind === 'fill') return el.fillable && !el.readOnly;
  if (step.kind === 'select' || step.kind === 'deselect') return el.tag === 'select';
  if (step.kind === 'check' || step.kind === 'uncheck') return ['checkbox', 'radio', 'switch'].includes(el.role);
  return true;
}

function selectRepairCandidates(
  snapshot: Snapshot,
  step: TrajectoryStep,
  normalizeOptions?: CacheNormalizeOptions,
): { candidates: ElementInfo[]; annotateFrame: boolean } {
  const locator = step.locator;
  if (!locator) return { candidates: [], annotateFrame: false };
  const descriptor = locator.frameDescriptor;
  if (!descriptor) {
    return {
      candidates: snapshot.elements.filter(el => el.frame === locator.frame && compatibleForStep(el, step)),
      annotateFrame: false,
    };
  }
  const matchedFrame = resolveFrameIndex(snapshot.frames, descriptor, normalizeOptions);
  if (matchedFrame !== undefined) {
    return {
      candidates: snapshot.elements.filter(el => el.frame === matchedFrame && compatibleForStep(el, step)),
      annotateFrame: !descriptor.isMain,
    };
  }
  const sameTierFrames = new Set<number>();
  for (const [index, frameDesc] of (snapshot.frames ?? []).entries()) {
    if (frameDesc && Boolean(frameDesc.isMain) === Boolean(descriptor.isMain)) sameTierFrames.add(index);
  }
  const candidates = snapshot.elements.filter(
    el =>
      (sameTierFrames.size > 0 ? sameTierFrames.has(el.frame) : descriptor.isMain ? el.frame === 0 : el.frame > 0) &&
      compatibleForStep(el, step),
  );
  return { candidates, annotateFrame: true };
}

/**
 * Lightweight 1-question self-healing for a drifted semantic locator during trajectory replay.
 * Uses a fast Decision model to pick the renamed/moved equivalent among compatible live elements
 * (~200ms) so the remaining trajectory steps continue replaying with zero LLM calls.
 */
export async function repairStepTarget(
  snapshot: Snapshot,
  step: TrajectoryStep,
  instruction: string,
  repairEngine: DecisionEngine,
  minConfidence: number,
  signal: AbortSignal,
  normalizeOptions?: CacheNormalizeOptions,
): Promise<{ element: ElementInfo; confidence: number; usage?: { input_tokens: number; output_tokens: number }; elapsedMs?: number } | undefined> {
  if (!step.locator) return undefined;
  const { candidates, annotateFrame } = selectRepairCandidates(snapshot, step, normalizeOptions);
  if (!candidates.length || candidates.length > 64) return undefined;

  const criteria: DecisionRequest['questions'][string]['criteria'] = {
    __none__: 'No observed control on this page corresponds to the original step target.',
    __ambiguous__: 'Multiple controls are indistinguishable.',
  };
  const byId = new Map<string, ElementInfo>();
  for (const [idx, el] of candidates.entries()) {
    const cid = `c${idx}`;
    byId.set(cid, el);
    const frameDesc = annotateFrame ? snapshot.frames?.[el.frame] : undefined;
    criteria[cid] = {
      role: el.role,
      name: el.name,
      tag: el.tag,
      ...(el.inputType ? { inputType: el.inputType } : {}),
      ...(el.fieldName ? { fieldName: el.fieldName } : {}),
      ...(el.formName ? { formName: el.formName } : {}),
      ...(el.context ? { context: el.context.slice(0, 200) } : {}),
      ...(frameDesc
        ? {
            frame: {
              ...(frameDesc.name ? { name: frameDesc.name } : {}),
              url: frameDesc.url,
              ...(frameDesc.title ? { title: frameDesc.title } : {}),
              ...(frameDesc.path.length ? { path: frameDesc.path } : {}),
            },
          }
        : {}),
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

export function formatLocatorPatch(spec: { role?: string; name?: string; tag?: string; fieldName?: string }): string {
  const q = (s: string) => JSON.stringify(s);
  if (spec.role && spec.name) return `page.getByRole(${q(spec.role)}, { name: ${q(spec.name)}, exact: true })`;
  if (spec.fieldName) return `page.locator(${q(`[name=${JSON.stringify(spec.fieldName)}]`)})`;
  if (spec.role) return `page.getByRole(${q(spec.role)})`;
  return `page.locator(${q(spec.tag || '*')})`;
}
