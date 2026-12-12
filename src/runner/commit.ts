import type { Page } from 'playwright-core';
import { modelElementId } from '../actions.js';
import {
  inputAction,
  inputMetadata,
  matchesControl,
  nativeFormBusy,
  readControl,
  reuseQuestions,
  sameNativeForm,
  type bindingAuthority,
  type InputBinding,
} from '../bindings.js';
import { verifyReadback } from '../completion.js';
import type { DecisionRequest, DecisionResult } from '../decision.js';
import { inspectFormValidation, toFormBlockers } from '../form-validation.js';
import { readbackIsCurrent, type Captured, type ElementRef } from '../observation.js';
import type {
  ActResult,
  ElementInfo,
  GroundedAction,
  RunBlocker,
  RunEffect,
  RunOptions,
  RunResult,
  RunVerification,
} from '../types.js';
import { buildStagePlacementRequest, encodeState, type SubmitRefused } from './prompts.js';

export type CommitPreCheckOutcome =
  | { kind: 'proceed' }
  | { kind: 'continue'; clearLastRequest?: boolean; submitRefused?: SubmitRefused }
  | { kind: 'finish'; result: RunResult };

export interface CommitPreCheckContext {
  instruction: string;
  action: GroundedAction;
  actions: Map<string, GroundedAction>;
  bindings: DecisionRequest['questions'];
  observed: Captured;
  inputs: InputBinding[];
  laterInputs: Set<InputBinding>;
  authority: Awaited<ReturnType<typeof bindingAuthority>>;
  submitRefused?: SubmitRefused;
  stepsCount: () => number;
  maxSteps: number;
  decide: (request: DecisionRequest, disclosed?: Record<string, string | string[]>) => Promise<DecisionResult>;
  capture: (purpose?: 'act' | 'readback') => Promise<Captured>;
  wait: (observed: Captured) => Promise<boolean>;
  perform: (action: GroundedAction, observed: Captured, kind: RunEffect['kind'], value?: string) => Promise<ActResult>;
  answerDialogs: (result: ActResult, observed: Captured) => Promise<RunResult | undefined>;
  setBlockers: (blockers: RunBlocker[]) => void;
  finish: (status: RunResult['status'], reason: RunResult['reason']) => RunResult;
}

export async function runCommitPreCheck(ctx: CommitPreCheckContext): Promise<CommitPreCheckOutcome> {
  const { instruction, action, actions, bindings, observed, inputs, laterInputs, authority } = ctx;
  const missing = inputs.filter(input => !input.applied && !laterInputs.has(input));
  const deferred = new Set(laterInputs);

  if (missing.length) {
    const placement = await ctx.decide(buildStagePlacementRequest(instruction, action, missing, observed));
    for (const [index, input] of missing.entries()) {
      if (placement.answers[`stage_input_${index}`]!.choice === 'later') deferred.add(input);
    }
    if (missing.some(input => !deferred.has(input))) {
      if (await ctx.wait(observed)) return { kind: 'continue' };
      // The actor chose to submit before applying supplied current-stage inputs. When this form has
      // controls they could bind to, refuse that submission once and send the screen back with the
      // unapplied inputs named; a second premature submit with no step between ends as before.
      if (!ctx.submitRefused && Object.keys(bindings).length) {
        return {
          kind: 'continue',
          clearLastRequest: true,
          submitRefused: { inputs: missing.filter(input => !deferred.has(input)).map(input => input.path) },
        };
      }
      return { kind: 'finish', result: ctx.finish('stopped', 'missing-input') };
    }
  }

  if (authority.form && (await nativeFormBusy(authority.form))) {
    const current = await ctx.capture();
    if (await ctx.wait(current)) return { kind: 'continue', clearLastRequest: true };
    return { kind: 'finish', result: ctx.finish('stopped', 'validation') };
  }

  const commitRef = action.target ? observed.refs.get(action.target.id) : undefined;
  const formRef = authority.form ?? commitRef;
  const preInspection = formRef ? await inspectFormValidation(formRef, commitRef) : undefined;

  // A changed value is repairable drift, not a rejection of the supplied value.
  if (!preInspection?.bypassed) {
    for (const input of inputs.filter(item => item.ref)) {
      const expected = inputAction(input, input.ref!.info);
      const current = await readControl(input.ref!);
      if (expected && matchesControl(current, expected.expected) && !current.valid) {
        if (preInspection?.validationErrors.length) {
          ctx.setBlockers(toFormBlockers(preInspection.validationErrors, 'validation', observed));
        }
        return { kind: 'finish', result: ctx.finish('stopped', 'validation') };
      }
    }
  }

  // Ask about only the remaining required fields, rather than doubling every binding question.
  const unbound: { target: ElementInfo; ref: ElementRef }[] = [];
  if (authority.form && !preInspection?.bypassed) {
    for (const target of observed.data.elements.filter(
      el => el.required && el.fillable && !el.disabled && !el.readOnly,
    )) {
      const ref = observed.refs.get(target.id)!;
      if (!(await sameNativeForm(ref, authority.form))) continue;
      let claimed = false;
      for (const input of inputs.filter(item => item.ref)) {
        if (
          input.ref!.frame === ref.frame &&
          (await ref.handle.evaluate((node, other) => node === other, input.ref!.handle))
        ) {
          claimed = true;
          break;
        }
      }
      if (!claimed) unbound.push({ target, ref });
    }
  }

  const repeats: { target: ElementInfo; ref: ElementRef; input: InputBinding; operation: ReturnType<typeof inputAction> }[] = [];
  if (unbound.length && inputs.length) {
    const reuse = await ctx.decide({
      state: encodeState({
        task: instruction,
        controls: unbound.map(({ target }) => ({ ...target, id: modelElementId(target.id) })),
        inputs: inputMetadata(inputs),
      }),
      questions: reuseQuestions(
        unbound.map(({ target }) => target),
        inputs,
      ),
    });
    for (const [index, entry] of unbound.entries()) {
      const path = reuse.answers[`reuse_${index}`]!.choice;
      if (path === '__none__') continue;
      const input = inputs.find(item => item.path === path)!;
      const operation = inputAction(input, entry.target);
      if (!operation) return { kind: 'finish', result: ctx.finish('stopped', 'missing-input') };
      repeats.push({ ...entry, input, operation });
    }
    for (const { operation, ref } of repeats) {
      if (matchesControl(await readControl(ref), operation!.expected)) continue;
      if (ctx.stepsCount() >= ctx.maxSteps) return { kind: 'finish', result: ctx.finish('stopped', 'step-limit') };
      const result = await ctx.perform(operation!.action, observed, 'input', operation!.value);
      const stopped = await ctx.answerDialogs(result, observed);
      if (stopped) return { kind: 'finish', result: stopped };
    }
  }

  if (authority.form && (await nativeFormBusy(authority.form))) {
    const current = await ctx.capture();
    if (await ctx.wait(current)) return { kind: 'continue', clearLastRequest: true };
    return { kind: 'finish', result: ctx.finish('stopped', 'validation') };
  }

  let drift = false;
  for (const { input, ref, operation } of repeats) {
    if (!matchesControl(await readControl(ref), operation!.expected)) {
      input.applied = false;
      drift = true;
    }
  }
  for (const input of inputs.filter(item => !deferred.has(item))) {
    if (input.applied && !input.ref) continue; // A verified earlier wizard step; final readback states what was observed.
    const expected = input.ref && inputAction(input, input.ref.info);
    const current = input.ref && (await readControl(input.ref).catch(() => undefined));
    if (!expected || !current || !matchesControl(current, expected.expected)) {
      input.applied = false;
      drift = true;
    } else if (!current.valid && !preInspection?.bypassed) {
      const latest = formRef ? await inspectFormValidation(formRef, commitRef) : undefined;
      if (latest?.validationErrors.length) {
        ctx.setBlockers(toFormBlockers(latest.validationErrors, 'validation', observed));
      }
      return { kind: 'finish', result: ctx.finish('stopped', 'validation') };
    }
  }
  if (drift) return { kind: 'continue' };

  if (formRef) {
    const inspection = await inspectFormValidation(formRef, commitRef);
    if (inspection.hasForm && !inspection.valid) {
      if (inspection.validationErrors.length > 0) {
        ctx.setBlockers(toFormBlockers(inspection.validationErrors, 'validation', observed));
        return { kind: 'finish', result: ctx.finish('stopped', 'validation') };
      }
      // Same send-back for a goal whose quoted values are fill candidates: the form is still missing
      // required inputs and a fill is on offer, so the actor gets one more decision before the run stops.
      if (!ctx.submitRefused && [...actions.values()].some(candidate => candidate.kind === 'fill')) {
        return { kind: 'continue', clearLastRequest: true, submitRefused: { form: 'invalid' } };
      }
      ctx.setBlockers(toFormBlockers(inspection.missingRequired, 'missing-value', observed));
      return { kind: 'finish', result: ctx.finish('stopped', 'missing-input') };
    }
  }

  return { kind: 'proceed' };
}

export interface ReconcileCommittedContext {
  page: () => Page;
  instruction: string;
  options: RunOptions;
  inputs: InputBinding[];
  capture: (purpose?: 'act' | 'readback') => Promise<Captured>;
  wait: (observed: Captured) => Promise<boolean>;
  decide: (request: DecisionRequest, disclosed?: Record<string, string | string[]>) => Promise<DecisionResult>;
  callerCondition: () => Promise<boolean>;
  callerAssertions: () => Promise<boolean>;
  getVerification: () => RunVerification | undefined;
  setVerification: (value: RunVerification | undefined) => void;
  setCallerRejectedDone: (value: boolean) => void;
  checkpoint: (value: RunVerification, actionKey: string) => void;
  finish: (status: RunResult['status'], reason: RunResult['reason']) => RunResult;
}

export async function reconcileCommitted(
  ctx: ReconcileCommittedContext,
  before: Map<string, number> | undefined,
  actionKey: string,
  reconcile = false,
): Promise<RunResult | undefined> {
  const { options, inputs } = ctx;
  if (await ctx.callerCondition()) {
    ctx.checkpoint(ctx.getVerification()!, actionKey);
    return ctx.finish('complete', 'verified');
  }
  if (!before && !options.until && !options.expect) return ctx.finish('unverified', 'observation-limit');

  let observed = await ctx.capture('readback');
  for (;;) {
    if (observed.data.truncatedTexts) return ctx.finish('unverified', 'observation-limit');
    if (options.until && (await ctx.callerCondition())) {
      ctx.checkpoint(ctx.getVerification()!, actionKey);
      return ctx.finish('complete', 'verified');
    }
    if (before) {
      const applied = inputs.filter(input => input.applied);
      const readback = await verifyReadback(before, observed.data, ctx.instruction, applied, ctx.decide);
      if (readback) {
        // The judgment took time: adopt it only while the same result and page status are still shown.
        // Otherwise observe again; the save itself is never replayed.
        if (!(await readbackIsCurrent(ctx.page(), observed, readback.verification.recordId!))) {
          observed = await ctx.capture('readback');
          continue;
        }
        for (const input of applied) input.readback = readback.verification.readback.includes(input.path);
        ctx.setVerification(readback.verification);
        ctx.checkpoint(readback.verification, actionKey);
        if (readback.stage === 'continue' || inputs.some(input => !input.applied)) {
          ctx.setVerification(undefined);
          return undefined;
        }
        if (options.expect && !options.until) {
          if (await ctx.callerAssertions()) return ctx.finish('complete', 'verified');
        }
        if (options.until) {
          if (await ctx.callerCondition()) return ctx.finish('complete', 'verified');
          ctx.setVerification(undefined);
          ctx.setCallerRejectedDone(true);
          return undefined;
        }
        return ctx.finish('complete', 'ui-readback');
      }
    }
    if (!(await ctx.wait(observed))) break;
    observed = await ctx.capture('readback');
  }

  if (await ctx.callerCondition()) {
    ctx.checkpoint(ctx.getVerification()!, actionKey);
    return ctx.finish('complete', 'verified');
  }
  if (options.expect && !options.until && (await ctx.callerAssertions())) {
    ctx.checkpoint(ctx.getVerification()!, actionKey);
    return ctx.finish('complete', 'verified');
  }
  // A commit-classified control can instead open a confirmation UI: the settle window went quiet
  // with no verified record and the caller condition still false. Hand the changed screen back to
  // the actor rather than ending the run, so the confirmation step it just made visible can be
  // decided on; its steps stay bounded by the run's own budgets. Reconciling a resumed unknown
  // save keeps returning unknown instead: a resume makes no new browser mutation.
  if (options.until && !reconcile) {
    ctx.setVerification(undefined);
    ctx.setCallerRejectedDone(true);
    return undefined;
  }
  return ctx.finish('unverified', options.until ? 'condition-unmet' : 'effect-unknown');
}
