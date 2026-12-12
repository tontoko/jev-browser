import { BrowserError } from './errors.js';
import type { DecisionEngine, DecisionRequest, DecisionResult, PreparedDecisionRequest } from './decision.js';

export interface TieredDecisionOptions {
  /** Fast, calibrated Decision model (e.g. JevDecisionEngine / System One / local classifier). */
  primary: DecisionEngine;
  /** Higher-reasoning fallback engine (e.g. OpenAIDecisionEngine with DeepSeek / GLM). */
  escalation: DecisionEngine;
  /** Escalate questions whose primary confidence is strictly below this threshold (default 0.85). */
  escalateBelowConfidence?: number;
  /** Route straight to the escalation engine when `state.stuckAction` is present (default true). */
  escalateOnStuck?: boolean;
  /** Fail over to the escalation engine when `primary` throws PROVIDER_ERROR or INVALID_DECISION (default true). */
  escalateOnPrimaryError?: boolean;
}

export interface TieredDecisionStats {
  primaryCalls: number;
  escalations: number;
  escalatedOnConfidence: number;
  escalatedOnStuck: number;
  escalatedOnError: number;
}

const sumUsage = (
  a?: { input_tokens: number; output_tokens: number },
  b?: { input_tokens: number; output_tokens: number },
) => ({
  input_tokens: (a?.input_tokens ?? 0) + (b?.input_tokens ?? 0),
  output_tokens: (a?.output_tokens ?? 0) + (b?.output_tokens ?? 0),
});

/**
 * Confidence-based hybrid router that leverages a fast Decision model's calibrated probabilities
 * for clear-cut steps and escalates only low-confidence questions, stuck loops, or provider errors
 * to a general-purpose LLM.
 */
export class TieredDecisionEngine implements DecisionEngine {
  readonly stats: TieredDecisionStats = {
    primaryCalls: 0,
    escalations: 0,
    escalatedOnConfidence: 0,
    escalatedOnStuck: 0,
    escalatedOnError: 0,
  };
  private readonly primary: DecisionEngine;
  private readonly escalation: DecisionEngine;
  private readonly threshold: number;
  private readonly escalateOnStuck: boolean;
  private readonly escalateOnPrimaryError: boolean;

  constructor(options: TieredDecisionOptions) {
    const threshold = options.escalateBelowConfidence ?? 0.85;
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new BrowserError('INVALID_ARGUMENT', 'escalateBelowConfidence must be between 0 and 1.');
    }
    this.primary = options.primary;
    this.escalation = options.escalation;
    this.threshold = threshold;
    this.escalateOnStuck = options.escalateOnStuck ?? true;
    this.escalateOnPrimaryError = options.escalateOnPrimaryError ?? true;
  }

  prepareRequest(request: DecisionRequest): PreparedDecisionRequest {
    const stateObj = request.state && typeof request.state === 'object' && !Array.isArray(request.state)
      ? (request.state as Record<string, unknown>)
      : undefined;
    if (this.escalateOnStuck && stateObj && Object.hasOwn(stateObj, 'stuckAction')) {
      return this.escalation.prepareRequest?.(request) ?? { request, finalize: result => result };
    }
    if (this.primary.prepareRequest && this.primary.prepareRequest === this.escalation.prepareRequest) {
      return this.primary.prepareRequest(request);
    }
    return { request, finalize: result => result };
  }

  async decide(request: DecisionRequest, options?: { signal?: AbortSignal; maxRetries?: number }): Promise<DecisionResult> {
    options?.signal?.throwIfAborted();
    const stateObj = request.state && typeof request.state === 'object' && !Array.isArray(request.state)
      ? (request.state as Record<string, unknown>)
      : undefined;

    // 1. If the runner detected an unchanged-DOM loop (`stuckAction`), go straight to the escalation LLM.
    if (this.escalateOnStuck && stateObj && Object.hasOwn(stateObj, 'stuckAction')) {
      this.stats.escalations++;
      this.stats.escalatedOnStuck++;
      return this.escalation.decide(request, options);
    }

    // 2. Run the fast calibrated Decision model first.
    this.stats.primaryCalls++;
    let primaryResult: DecisionResult;
    try {
      primaryResult = await this.primary.decide(request, options);
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      const canFailover = this.escalateOnPrimaryError
        && (!(error instanceof BrowserError) || error.code === 'PROVIDER_ERROR' || error.code === 'INVALID_DECISION');
      if (!canFailover) throw error;
      this.stats.escalations++;
      this.stats.escalatedOnError++;
      return this.escalation.decide(request, options);
    }

    // 3. Check calibrated confidence scores; keep high-confidence answers and escalate only uncertain ones.
    const lowIds = Object.keys(request.questions).filter(id => {
      const ans = primaryResult.answers[id];
      return !ans || ans.confidence < this.threshold;
    });
    if (!lowIds.length) return primaryResult;

    this.stats.escalations++;
    this.stats.escalatedOnConfidence++;
    // If `action` or `action_effect` is uncertain, escalate `action` + `action_effect` / `effect_*` together so the escalation model stays coherent.
    const hasActionEffect = Object.hasOwn(request.questions, 'action_effect');
    const escalateActionGroup = lowIds.includes('action') || (hasActionEffect && lowIds.includes('action_effect'));
    const escalateKeys = escalateActionGroup
      ? new Set([
          ...lowIds,
          ...(Object.hasOwn(request.questions, 'action') ? ['action'] : []),
          ...(hasActionEffect ? ['action_effect'] : []),
          ...Object.keys(request.questions).filter(k => k.startsWith('effect_')),
        ])
      : new Set(lowIds);
    const escalatedQuestions = Object.fromEntries(
      Object.entries(request.questions).filter(([id]) => escalateKeys.has(id)),
    );
    const escalatedResult = await this.escalation.decide({ state: request.state, questions: escalatedQuestions }, options);

    const mergedAnswers: DecisionResult['answers'] = { ...primaryResult.answers };
    for (const id of escalateKeys) {
      if (escalatedResult.answers[id]) mergedAnswers[id] = escalatedResult.answers[id]!;
    }
    const models = [...new Set([
      ...(primaryResult.models ?? (primaryResult.model ? [primaryResult.model] : [])),
      ...(escalatedResult.models ?? (escalatedResult.model ? [escalatedResult.model] : [])),
    ])];
    return {
      answers: mergedAnswers,
      ...(models.length === 1 ? { model: models[0] } : {}),
      ...(models.length ? { models } : {}),
      usage: sumUsage(primaryResult.usage, escalatedResult.usage),
      elapsedMs: (primaryResult.elapsedMs ?? 0) + (escalatedResult.elapsedMs ?? 0),
    };
  }
}
