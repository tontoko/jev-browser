import { randomUUID } from 'node:crypto';
import { applyCombobox } from './widgets.js';
import {resolveInputSelections,selectionTarget} from './selection.js';
import type { Page } from 'playwright-core';
import type { DecisionEngine, DecisionRequest, DecisionResult } from './decision.js';
import { BrowserError } from './errors.js';
import { actionCandidates, actionDescription, modelElementId, inputBindings, resolveSelectChoice } from './actions.js';
import { decideFrontier, type DecisionUsage } from './frontier.js';
import { bindingQuestions, flattenInputs, inputAction, matchesControl, privateFilter, publicInputs, readControl, bindingAuthority, nativeFormBusy, needsBinding, sameNativeForm, type InputBinding } from './bindings.js';
import { recordCounts, waitForRelevantChange } from './completion.js';
import { type Captured, type ElementRef, type RegionIndex } from './observation.js';
import { settleBusyObservation, settlePostActionTransition } from './spa-settle.js';
import type { ActionPlan, ActResult, GoalCheckpoint, GroundedAction, OperationContext, RunEffect, RunOptions, RunResult, RunVerification, RunAssertion, RunBlocker, SelectionResolution } from './types.js';
import { reconcileCommitted, runCommitPreCheck } from './runner/commit.js';
import {
  actionAuthorityKey,
  buildActionDecisionRequest,
  buildBlockerDiagnosisRequest,
  buildDialogDecisionRequest,
  buildRegionDecisionRequest,
  type StuckHint,
  type SubmitRefused,
} from './runner/prompts.js';

export interface PendingCommitState { effectId: string; before?: [string,number][]; inputPaths: string[]; actionKey: string }
export interface ResolvedInput {path:string;resolution:SelectionResolution}
export interface RunSeed { resolutions?: ResolvedInput[]; carriedInputs?: string[]; checkpoints?: GoalCheckpoint[]; checkpointedInputs?: string[]; pendingUnknown?: PendingCommitState; verifiedActionKeys?: string[] }

export interface RunHost {
  page(): Page;
  capture(): Promise<Captured>;
  captureChoice(ref:ElementRef,value:string,anchor:Captured):Promise<Captured>;
  regions():Promise<RegionIndex>;
  captureRegion(ref:ElementRef):Promise<Captured>;
  engine(): DecisionEngine;
  operation(): OperationContext;
  perform(plan: ActionPlan, captured: Captured, values: Record<string,string>, started: () => void): Promise<ActResult>;
  assert(condition: RunAssertion): Promise<void>;
  rememberCarriedInputs?(paths: string[]): void;
  rememberResolutions?(inputs: ResolvedInput[]): void;
  rememberPendingCommit?(state: PendingCommitState): void;
  rememberCheckpointAction?(key: string): void;
  candidateLimit: number;
}
const positive = (value: number, name: string) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new BrowserError('INVALID_ARGUMENT', `${name} must be a positive integer.`);
  return value;
};

/** One task owns one write lane. Independent questions share a state; effects never race. */
export async function runGoal(host: RunHost, instruction: string, options: RunOptions, seed: RunSeed = {}): Promise<RunResult> {
  if (!instruction.trim()) throw new BrowserError('INVALID_ARGUMENT','A nonempty instruction is required.');
  const inputs = flattenInputs(options.values), checkpointed=new Set(seed.checkpointedInputs??[]), priorReadback=new Set((seed.checkpoints??[]).flatMap(checkpoint=>checkpoint.verification.readback));
  for(const input of inputs)if(checkpointed.has(input.path)){input.checkpointed=true;input.applied=true;input.readback=priorReadback.has(input.path);}
  for(const input of inputs)if(seed.carriedInputs?.includes(input.path))input.applied=true;
  for(const input of inputs){const resolved=seed.resolutions?.find(resolved=>resolved.path===input.path);if(resolved)input.resolution=structuredClone(resolved.resolution);}
  const filter = privateFilter(inputs), runSignal = host.operation().signal;
  const maxSteps = positive(options.maxSteps ?? 100, 'maxSteps');
  const maxDecisions = positive(options.maxDecisions ?? 32, 'maxDecisions');
  const settle = positive(options.settleTimeoutMs ?? 2000, 'settleTimeoutMs');
  const maxNoProgress = positive(options.maxNoProgressSteps ?? 3, 'maxNoProgressSteps');
  const retries=options.decisionRetries??2;
  if(!Number.isSafeInteger(retries)||retries<0||retries>2)throw new BrowserError('INVALID_ARGUMENT','decisionRetries must be 0, 1, or 2.');
  const steps: ActResult[] = [], effects: RunEffect[] = [], checkpoints: GoalCheckpoint[] = structuredClone(seed.checkpoints??[]), captures = new Set<Captured>();
  const usage: DecisionUsage = { requests: 0, questions: 0, serialDecisionDepth: 0, inputTokens: 0, outputTokens: 0, providerMs: 0 };
  const runStartedAt = performance.now();
  const timings = { observationMs: 0, actionMs: 0, waitMs: 0 };
  const regionIndexes:RegionIndex[]=[],regionHistory:NonNullable<RunResult['regions']>=[];
  const activeRegions=new Map<string,{ref:ElementRef;url:string}>();
  let verification: RunVerification | undefined;
  let blockers:RunBlocker[]=[];
  let callerRejectedDone=false;
  // Why the last chosen submission was not executed; cleared by the next performed step.
  let submitRefused: SubmitRefused | undefined;
  const verifiedActionKeys=new Set(seed.verifiedActionKeys??[]);
  let transitioning=new Set<InputBinding>();
  let lastDecision: Omit<DecisionResult,'answers'> = {}, commit: RunEffect | undefined;
  const finish = (status: RunResult['status'], reason: RunResult['reason']): RunResult => {
    host.rememberResolutions?.(inputs.flatMap(input=>input.resolution?[{path:input.path,resolution:structuredClone(input.resolution)}]:[]));
    host.rememberCarriedInputs?.(inputs.filter(input=>input.applied&&!input.checkpointed&&(!input.ref||transitioning.has(input))).map(input=>input.path));
    return filter({status, reason, steps, ...(blockers.length?{blockers}:{}), ...(regionHistory.length?{regions:regionHistory}:{}), inputs: publicInputs(inputs), effects, ...(checkpoints.length?{checkpoints}:{}), usage, timings: { totalMs: Math.round(performance.now() - runStartedAt), observationMs: Math.round(timings.observationMs), providerMs: Math.round(usage.providerMs), actionMs: Math.round(timings.actionMs), waitMs: Math.round(timings.waitMs) }, ...(verification ? { verification } : {})});
  };
  async function decide(request: DecisionRequest, disclosed?: Record<string,string|string[]>): Promise<DecisionResult> {
    const filtered = filter(request) as DecisionRequest;
    // Only the explicit selection comparison receives its opted-in literal values.
    if(disclosed)filtered.state={...(filtered.state as Record<string,never>),suppliedSelections:structuredClone(disclosed)};
    const { signal } = host.operation(); signal.throwIfAborted();
    let result: DecisionResult;
    try {
      result = await decideFrontier(host.engine(), filtered, { signal, usage, maxRequests: maxDecisions, maxRetries: retries });
    } catch (error) {
      if (error instanceof BrowserError) throw error;
      signal.throwIfAborted();
      throw new BrowserError('PROVIDER_ERROR','The decision provider failed; browser effects were not replayed.',{cause:error});
    }
    signal.throwIfAborted();
    const { answers: unused, ...metadata } = result; lastDecision = metadata;
    return result;
  }
  async function capture(purpose:'act'|'readback'='act'): Promise<Captured> {
    const current=activeRegions.get(purpose);
    if(current&&current.url===host.page().url()&&await current.ref.handle.evaluate(el=>el.isConnected&&!el.closest('[inert],[aria-hidden="true"]')).catch(()=>false)&&await current.ref.handle.isVisible().catch(()=>false)){
      const scoped=await host.captureRegion(current.ref);captures.add(scoped);return scoped;
    }
    activeRegions.delete(purpose);
    const capStart = performance.now();
    const observed=await host.capture();timings.observationMs += performance.now() - capStart;captures.add(observed);
    if(options.scope||(!observed.data.truncatedElements&&!observed.data.truncatedTexts))return observed;
    const index=await host.regions();regionIndexes.push(index);
    if(!index.data.length)throw new BrowserError('OBSERVATION_LIMIT','No bounded semantic region can resolve the truncated page.');
    const decision = await decide(buildRegionDecisionRequest(instruction, purpose, index.data));
    const choice=decision.answers.region!.choice;
    if(choice==='__ambiguous__')throw new BrowserError('AMBIGUOUS_REGION','The task cannot distinguish the observed regions.');
    const ref=index.refs.get(choice);if(!ref)throw new BrowserError('OBSERVATION_LIMIT','No relevant region was selected.');
    const scoped=await host.captureRegion(ref);captures.add(scoped);
    if(scoped.data.truncatedElements||scoped.data.truncatedTexts)throw new BrowserError('OBSERVATION_LIMIT','The selected region still exceeds observation limits.');
    activeRegions.set(purpose,{ref,url:host.page().url()});regionHistory.push({purpose,name:ref.info.name,role:ref.info.role,frame:ref.info.frame});
    return scoped;
  }
  async function callerCondition(): Promise<boolean> {
    if(!options.until||inputs.some(input=>!input.applied))return false;
    const op=host.operation(), yes=await options.until(host.page(),op);op.signal.throwIfAborted();
    if(yes!==true)return false;
    if(options.expect)return callerAssertions();
    verification={source:'caller',basis:'condition',readback:[],unobserved:inputs.map(input=>input.path)};return true;
  }
  async function callerAssertions(): Promise<boolean> {
    if(!options.expect||inputs.some(input=>!input.applied))return false;
    const conditions=Array.isArray(options.expect)?options.expect:[options.expect];
    for(const condition of conditions)await host.assert(condition);
    verification={source:'caller',basis:'assertion',readback:[],unobserved:inputs.map(input=>input.path)};
    return true;
  }
  async function perform(action: GroundedAction, observed: Captured, kind: RunEffect['kind'], value?: string, confidence = 0, beforeCommit?: Map<string,number>): Promise<ActResult> {
    if(steps.length>=maxSteps)throw new BrowserError('STEP_LIMIT','The goal exhausted its browser action budget.');
    const plan: ActionPlan={id:randomUUID(),snapshotId:observed.data.id,action,confidence,decision:lastDecision};
    const effect: RunEffect={id:plan.id,kind,status:'attempted',...(action.valueKey?{input:action.valueKey}:{})};
    let started=false;
    try {
      transitioning.clear();
      const actStart = performance.now();
      const result=await host.perform(plan,observed,value===undefined?{}:{[action.valueKey!]:value},()=>{
        started=true;effects.push(effect);if(kind==='commit'){
          commit=effect;host.rememberPendingCommit?.({effectId:effect.id,...(beforeCommit?{before:[...beforeCommit]}:{}),inputPaths:inputs.filter(input=>input.applied).map(input=>input.path),actionKey:actionAuthorityKey(action,observed.data.url)});
        }
      });
      timings.actionMs += performance.now() - actStart;
      steps.push(result);effect.status=kind==='commit'||result.status==='dialog'?'unknown':'observed';
      callerRejectedDone=false;submitRefused=undefined;
      return result;
    } catch(error) { if(started)effect.status='unknown';throw error; }
  }
  async function answerDialogs(result: ActResult, observed: Captured): Promise<RunResult | undefined> {
    while (result.status === 'dialog') {
      const dialog = result.dialog!;
      if (!['confirm','alert'].includes(dialog.type)) return finish('stopped','dialog');
      if (steps.length >= maxSteps) return finish('stopped','step-limit');
      const decision = await decide(buildDialogDecisionRequest(instruction, result.plan.action, dialog));
      if (decision.answers.dialog!.choice !== 'accept') return finish('stopped','permission-required');
      result = await perform({ kind:'dialog', dialog, accept:true }, observed, 'advance', undefined, decision.answers.dialog!.confidence);
    }
  }
  async function waitForChange(observed: Captured, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
    const wStart = performance.now();
    try { return await waitForRelevantChange(host.page(), observed, timeoutMs, signal); }
    finally { timings.waitMs += performance.now() - wStart; }
  }
  async function wait(observed: Captured): Promise<boolean> {
    const op = host.operation();
    return waitForChange(observed, Math.min(op.timeoutMs, observed.data.busy ? op.timeoutMs : settle), op.signal);
  }
  let lastSettledBusyKey: string | undefined;
  let pendingTransitionFrom: Captured | undefined;
  async function settleBusy(observed: Captured, purpose: 'act' | 'readback' = 'act'): Promise<Captured> {
    const settled = await settleBusyObservation(observed, {
      lastSettledKey: lastSettledBusyKey,
      settleTimeoutMs: settle,
      operation: () => host.operation(),
      capture: () => capture(purpose),
      waitForChange,
    });
    lastSettledBusyKey = settled.settledKey;
    return settled.observed;
  }
  async function settlePostAction(previous: Captured, purpose: 'act' | 'readback' = 'act'): Promise<Captured> {
    const settled = await settlePostActionTransition(previous, {
      lastSettledKey: lastSettledBusyKey,
      settleTimeoutMs: settle,
      operation: () => host.operation(),
      capture: () => capture(purpose),
      waitForChange,
    });
    lastSettledBusyKey = settled.settledKey;
    return settled.observed;
  }
  function checkpoint(value:RunVerification, actionKey:string): void {
    const stageInputs=inputs.filter(input=>input.applied&&!input.checkpointed);
    commit!.status='observed';
    checkpoints.push({id:randomUUID(),effectId:commit!.id,verification:structuredClone(value),inputPaths:stageInputs.map(input=>input.path),...(value.recordId?{resultRecordId:value.recordId}:{})});
    for(const input of stageInputs){input.checkpointed=true;input.ref=undefined;delete input.target;}
    host.rememberCheckpointAction?.(actionKey);verifiedActionKeys.add(actionKey);
    commit=undefined;activeRegions.clear();
  }
  async function readCommitted(before: Map<string, number> | undefined, actionKey: string, reconcile = false, preAction?: Captured): Promise<RunResult | undefined> {
    return reconcileCommitted(
      {
        page: () => host.page(),
        instruction,
        options,
        inputs,
        capture,
        wait,
        settlePostAction,
        decide,
        callerCondition,
        callerAssertions,
        getVerification: () => verification,
        setVerification: value => { verification = value; },
        setCallerRejectedDone: value => { callerRejectedDone = value; },
        checkpoint,
        finish,
      },
      before,
      actionKey,
      reconcile,
      preAction,
    );
  }
  try {
    if(seed.pendingUnknown){
      const pending=seed.pendingUnknown,paths=new Set(pending.inputPaths);
      if(inputs.filter(input=>paths.has(input.path)).length!==paths.size)
        throw new BrowserError('CONTINUATION_CONFLICT','Pending commit inputs are missing.');
      for(const input of inputs)if(paths.has(input.path))input.applied=true;
      commit={id:pending.effectId,kind:'commit',status:'unknown'};effects.push(commit);
      const reconciled=await readCommitted(pending.before?new Map(pending.before):undefined,pending.actionKey,true);
      if(reconciled)return reconciled;
    }
    let lastRequest='';
    let lastAttempt: { domKey: string; actionKey: string; action: ReturnType<typeof actionDescription>; repeats: number } | undefined;
    let stuckHint: StuckHint | undefined;
    for(;;){
      host.operation().signal.throwIfAborted();
      let settledObserved: Captured | undefined;
      if(pendingTransitionFrom){
        const previous=pendingTransitionFrom;pendingTransitionFrom=undefined;
        settledObserved=await settlePostAction(previous,'act');
      }
      if(await callerCondition())return finish('complete','verified');
      if(steps.length>=maxSteps)return finish('stopped','step-limit');
      let observed=settledObserved??await capture();
      if(steps.length&&observed.data.busy)observed=await settleBusy(observed,'act');
      if(observed.data.truncatedElements)throw new BrowserError('OBSERVATION_LIMIT','The run cannot act on an incomplete control observation.');
      const currentDomKey = JSON.stringify({ url: observed.data.url, changeKeys: observed.changeKeys });
      if (lastAttempt) {
        if (currentDomKey === lastAttempt.domKey) {
          lastAttempt.repeats++;
          if (lastAttempt.repeats >= maxNoProgress) return finish('stopped', 'no-progress');
          stuckHint = {
            action: lastAttempt.action,
            attempts: lastAttempt.repeats,
            hint: 'The previous action produced no visible DOM change. Avoid repeating the identical action on the unchanged screen; try a different control, overwrite the target field cleanly, or choose __none__ if blocked.',
          };
        } else {
          lastAttempt = undefined;
          stuckHint = undefined;
        }
      }
      for(const input of inputs.filter(input=>input.applied&&input.ref)){
        const action=inputAction(input,input.ref!.info);
        const state=await readControl(input.ref!).catch(()=>undefined);
        if(transitioning.has(input)&&(!state?.connected||!await input.ref!.handle.isVisible().catch(()=>false))){input.ref=undefined;delete input.target;continue;}
        if(!action||!state||!matchesControl(state,action.expected)){input.applied=false;input.ref=undefined;delete input.target;}
      }
      const quoted=inputs.length?{}:inputBindings(instruction).values;
      const offered=actionCandidates(observed.data,quoted,host.candidateLimit);
      const actions=new Map([...offered].filter(([,action])=>(!inputs.length||!['fill','press'].includes(action.kind))&&!verifiedActionKeys.has(actionAuthorityKey(action,observed.data.url))));
      // The observation shows only `filled`, so a field holding its quoted value looks unchanged by the fill.
      // Like a supplied input that already matches, that fill has nothing left to do; the field's value is not shown.
      for(const[id,action]of actions)if(action.kind==='fill'&&action.valueKey!==undefined&&Object.hasOwn(quoted,action.valueKey)){
        const ref=observed.refs.get(action.target!.id),state=ref&&await readControl(ref).catch(()=>undefined);
        if(state&&matchesControl(state,quoted[action.valueKey]))actions.delete(id);
      }
      const bindings=bindingQuestions(observed.data,inputs,true);
      if(!actions.size&&!Object.keys(bindings).length&&steps.length&&await wait(observed))continue;
      const phase = inputs.some(input => !input.applied) ? (Object.keys(bindings).length ? 'bind-inputs' : 'find-inputs') : 'continue';
      const request = buildActionDecisionRequest({
        instruction,
        phase,
        actions,
        bindings,
        observed,
        inputs,
        steps,
        checkpoints,
        hasUntil: Boolean(options.until),
        callerRejectedDone,
        submitRefused,
        stuckHint,
      });
      const key=JSON.stringify(filter(request));
      if(key===lastRequest){if(await wait(observed))continue;if(await callerCondition())return finish('complete','verified');return finish('stopped',inputs.some(i=>!i.applied)?'missing-input':'no-match');}
      lastRequest=key;
      const decision=await decide(request);
      const assignments=new Map<InputBinding,string>(),confidences=new Map<InputBinding,number>(),laterInputs=new Set<InputBinding>();let ambiguous=false;
      const requested=inputs.filter(needsBinding);
      for(const[index,id]of Object.keys(bindings).entries()){
        const input=requested[index]!;
        confidences.set(input,decision.answers[id]!.confidence);
        const choice=decision.answers[id]!.choice;
        if(choice==='__ambiguous__'){ambiguous=true;continue;}
        if(choice==='__later__'){laterInputs.add(input);continue;}
        if(choice!=='__none__')assignments.set(input,choice);
      }
      const collisions=new Set([...assignments.values()].filter((target,index,array)=>array.indexOf(target)!==index));
      if(collisions.size){
        const conflicting=[...assignments].filter(([,target])=>collisions.has(target)).map(([input])=>input);
        const retry=bindingQuestions(observed.data,conflicting);
        for(const question of Object.values(retry))question.instructions+=' Previous independent answers collided on one control. Distinct input paths must map to distinct primary controls. Use __ambiguous__ rather than dropping a supplied field.';
        const repaired=await decide({...request,questions:retry});
        for(const[index,id]of Object.keys(retry).entries()){
          const input=conflicting[index]!;
          confidences.set(input,repaired.answers[id]!.confidence);
          const choice=repaired.answers[id]!.choice;
          if(choice.startsWith('__')){assignments.delete(input);ambiguous=true;}else assignments.set(input,choice);
        }
        if(new Set(assignments.values()).size!==assignments.size)ambiguous=true;
      }
      if(ambiguous)return finish('stopped','ambiguous');
      const planned=[...assignments].map(([input,id])=>{
        const target=observed.data.elements.find(e=>modelElementId(e.id)===id)!;
        const operation=inputAction(input,target);
        if(operation&&input.resolutionTarget!==target.id){delete input.resolution;delete input.resolutionTarget;}
        return {input,target,operation,ref:observed.refs.get(target.id)!};
      });
      const choice=decision.answers.action!.choice;
      let action=actions.get(choice);
      const kind=action&&action.kind!=='scroll'&&action.kind!=='hover'?decision.answers[`effect_${choice}`]!.choice:'advance';
      if(kind==='forbidden')return finish('stopped','permission-required');
      const authority=await bindingAuthority([...planned.map(({input,ref})=>({input,ref})),...inputs.filter(input=>input.applied&&input.ref).map(input=>({input,ref:input.ref!}))],kind==='commit'&&action?.target?observed.refs.get(action.target.id):undefined);
      if(authority.stale){lastRequest='';continue;} // A replaced form needs a new observation, not a false ambiguity verdict.
      if(!authority.valid)return finish('stopped','ambiguous');
      if(authority.form && await nativeFormBusy(authority.form)){
        if(await wait(observed)){lastRequest='';continue;}
        return finish('stopped','validation');
      }
      const unresolvedSelections=planned.filter(entry=>entry.target.tag==='select'&&!entry.operation);
      const knownBindings=planned.some(entry=>!!entry.operation);
      let selectionBlockers:RunBlocker[]=[];
      if(unresolvedSelections.length&&!knownBindings){
        selectionBlockers=await resolveInputSelections(unresolvedSelections,options.semanticInputs??{},decide);
        for(const entry of unresolvedSelections){
          entry.operation=inputAction(entry.input,entry.target);
          if(entry.input.resolution)confidences.set(entry.input,Math.min(confidences.get(entry.input)!,entry.input.resolution.confidence));
        }
      }
      const beforeInputs=steps.length;
      let stale=false;
      for(const {input,target,operation,ref}of planned){
        if(!operation)continue;
        if(steps.length>=maxSteps)return finish('stopped','step-limit');
        const current=await readControl(ref);
        if(!matchesControl(current,operation.expected)||(target.role==='combobox'&&target.tag!=='select'&&!input.applied)){
          if(target.role==='combobox'&&target.tag!=='select'){
            input.ref=await applyCombobox(input,ref,observed,{
              perform:(action,snapshot,value)=>perform(action,snapshot,'input',value,confidences.get(input)!),
              captureChoice:async(ref,value,anchor)=>{const snapshot=await host.captureChoice(ref,value,anchor);captures.add(snapshot);return snapshot;},
              operation:()=>{const op=host.operation();return {...op,timeoutMs:Math.min(op.timeoutMs,settle)};},
            });
            input.target=input.ref.info.id;input.applied=true;
            stale=true;break; // The interaction changed the observation; preserve applied bindings and re-observe.
          }
          try {const result=await perform(operation.action,observed,'input',operation.value,confidences.get(input)!);const stopped=await answerDialogs(result,observed);if(stopped)return stopped;}
          catch(error){if(error instanceof BrowserError&&error.code==='STALE_TARGET'){stale=true;break;}throw error;}
          const after=await readControl(ref);
          if(!matchesControl(after,operation.expected))return finish('unverified','value-mismatch');
        }
        input.applied=true;input.ref=ref;input.target=target.id;
      }
      if(stale)continue;
      // Apply ready bindings before resolving options that they may change.
      if(unresolvedSelections.length&&knownBindings){lastRequest='';continue;}
      if(selectionBlockers.length){
        if(steps.length>beforeInputs)continue;
        blockers=selectionBlockers;return finish('stopped','unresolved-input');
      }
      if(choice==='__inputs__')continue;
      if(!action){
        // The speculative no-action answer predates these actual input effects.
        // Ask on their new state before any final caller verification; do not guess a Save or resample unchanged evidence.
        if(steps.length>beforeInputs){lastRequest='';continue;}
        if(await callerCondition()||!options.until&&await callerAssertions())return finish('complete','verified');
        if(await wait(observed))continue;
        if(await callerCondition())return finish('complete','verified');
        if(choice==='__done__'&&options.until){
          if(callerRejectedDone)return finish('unverified','condition-unmet');
          callerRejectedDone=true;lastRequest='';continue;
        }
        if(choice==='__none__'&&inputs.every(input=>input.applied)){
          const diagnosis = await decide(buildBlockerDiagnosisRequest(instruction, observed, inputs, steps));
          if(await callerCondition()||!options.until&&await callerAssertions())return finish('complete','verified');
          if(diagnosis.answers.blocker!.choice==='missing'){
            const answer=diagnosis.answers.blocker_field,target=answer&&observed.data.elements.find(element=>modelElementId(element.id)===answer.choice);
            if(answer&&target&&answer.confidence>=0.8)blockers=[{reason:'missing-value',target:selectionTarget(target),confidence:answer.confidence,threshold:0.8}];
            return finish('stopped','missing-input');
          }
          return finish('stopped','no-match');
        }
        return finish(choice==='__done__'?'unverified':'stopped',inputs.some(i=>!i.applied)?'missing-input':choice==='__done__'?'model-complete':'no-match');
      }
      // The speculative action was chosen before this control's input was applied.
      // Re-decide from the resulting state instead of undoing that input with an obsolete answer.
      if(action.target&&planned.some(entry=>entry.input.applied&&entry.target.id===action!.target!.id)){lastRequest='';continue;}
      if(action.deferred){
        action=await resolveSelectChoice(action,instruction,decide,host.candidateLimit)??undefined;
        if(!action)return finish('stopped','no-match');
      }
      if (kind === 'commit') {
        const check = await runCommitPreCheck({
          instruction,
          action,
          actions,
          bindings,
          observed,
          inputs,
          laterInputs,
          authority,
          submitRefused,
          stepsCount: () => steps.length,
          maxSteps,
          decide,
          capture,
          wait,
          perform,
          answerDialogs,
          finish,
        });
        if (check.kind === 'finish') return check.result;
        if (check.kind === 'continue') {
          if (check.submitRefused) submitRefused = check.submitRefused;
          if (check.clearLastRequest) lastRequest = '';
          continue;
        }
      }
      if(steps.length>=maxSteps)return finish('stopped','step-limit');
      const carried: InputBinding[]=[];
      const advanceRef=kind==='advance'&&action.target?observed.refs.get(action.target.id):undefined;
      let replaced=false;
      if(advanceRef){
        for(const input of inputs.filter(input=>input.applied&&input.ref))if(await sameNativeForm(input.ref!,advanceRef)){
          const expected=inputAction(input,input.ref!.info),state=await readControl(input.ref!);
          // The form was replaced after the authority check: observe again, as for a stale authority, rather than report a validation failure.
          if(!state.connected){replaced=true;break;}
          if(!expected||!matchesControl(state,expected.expected)||!state.valid)return finish('stopped','validation');
          carried.push(input);
        }
      }
      if(replaced){lastRequest='';continue;}
      let beforeCommit:Map<string,number>|undefined=recordCounts(observed.data);
      if(kind==='commit'&&regionHistory.length){
        // Narrowing an input form must not make an old result elsewhere look newly created.
        const whole=await host.capture();captures.add(whole);
        beforeCommit=whole.data.recordInventoryComplete!==false?recordCounts(whole.data):undefined;
      }
      const attemptActionKey = `${actionAuthorityKey(action, observed.data.url)}:${action.valueKey ?? ''}:${action.option?.index ?? ''}:${action.direction ?? ''}`;
      try {
        const result=await perform(action,observed,kind==='commit'?'commit':'advance',action.valueKey?quoted[action.valueKey]:undefined,decision.answers.action!.confidence,beforeCommit);
        const stopped=await answerDialogs(result,observed);if(stopped)return stopped;
      }catch(error){if(error instanceof BrowserError&&error.code==='STALE_TARGET')continue;throw error;}
      if (lastAttempt && lastAttempt.domKey === currentDomKey && lastAttempt.actionKey === attemptActionKey) {
        // repeats incremented on next observation if DOM stays identical
      } else {
        lastAttempt = { domKey: currentDomKey, actionKey: attemptActionKey, action: actionDescription(action), repeats: 0 };
      }
      if(kind==='commit'){
        const commitKey=actionAuthorityKey(action,observed.data.url);
        const done=await readCommitted(beforeCommit,commitKey,false,observed);if(done)return done;lastRequest='';continue;
      }
      pendingTransitionFrom=observed;
      transitioning=new Set(carried);
    }
  }catch(error){
    if(error instanceof BrowserError&&error.code==='STEP_LIMIT')return finish('stopped','step-limit');
    const publicError=error instanceof BrowserError?error:new BrowserError(runSignal.aborted?'CANCELLED':'RUN_FAILED','The run was interrupted; inspect its partial result before retrying.',{cause:error});
    publicError.partial=finish(commit?'unverified':'stopped',commit?'effect-unknown':'error');throw publicError;
  }finally{await Promise.allSettled([...captures,...regionIndexes].map(observed=>observed.dispose()));}
}
