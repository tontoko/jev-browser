import type {
  ChoiceCriteria,
  ChoiceQuestion,
  EntryType,
  Fetch,
  JsonValue,
  Usage,
} from '@typesafe-ai/sdk';
import type {
  DecisionChoiceCriteria,
  DecisionChoiceQuestion,
  DecisionEntry,
  DecisionFetch,
  DecisionJsonValue,
  DecisionRequest,
  DecisionResult,
  DecisionUsage,
  JevOptions,
} from '../../dist/decision.js';
import type { OpenAIDecisionOptions } from '../../dist/openai-decision.js';

type AssertBidirectional<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type AssertAssignable<From, To> = [From] extends [To] ? true : never;

export const jsonValueCompat: AssertBidirectional<DecisionJsonValue, JsonValue> = true;
export const entryCompat: AssertBidirectional<DecisionEntry, EntryType> = true;
export const choiceCriteriaCompat: AssertBidirectional<DecisionChoiceCriteria, ChoiceCriteria> = true;
export const choiceQuestionCompat: AssertBidirectional<DecisionChoiceQuestion, ChoiceQuestion> = true;
export const usageCompat: AssertBidirectional<DecisionUsage, Usage> = true;
export const fetchCompat: AssertBidirectional<DecisionFetch, Fetch> = true;

export const requestStateCompat: AssertBidirectional<DecisionRequest['state'], EntryType> = true;
export const requestQuestionsCompat: AssertBidirectional<DecisionRequest['questions'], Record<string, ChoiceQuestion>> = true;
export const resultUsageCompat: AssertBidirectional<NonNullable<DecisionResult['usage']>, Usage> = true;
export const jevFetchCompat: AssertBidirectional<NonNullable<JevOptions['fetch']>, Fetch> = true;
export const globalFetchToJev: AssertAssignable<typeof globalThis.fetch, NonNullable<JevOptions['fetch']>> = true;
export const globalFetchToOpenAI: AssertAssignable<typeof globalThis.fetch, NonNullable<OpenAIDecisionOptions['fetch']>> = true;
export const sdkFetchToOpenAI: AssertAssignable<Fetch, NonNullable<OpenAIDecisionOptions['fetch']>> = true;
export const jevFetchToOpenAI: AssertBidirectional<NonNullable<JevOptions['fetch']>, NonNullable<OpenAIDecisionOptions['fetch']>> = true;
