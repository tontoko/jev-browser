import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  BrowserError,
  ChatCompletionsImageUnderstanding,
  JevDecisionEngine,
  OpenAIDecisionEngine,
  SystemOneScreenJudge,
} from '../dist/index.js';

const decisionRequest = {
  state: { screen: 'rail-error-boundary' },
  questions: {
    action: {
      type: 'choice',
      instructions: 'Pick one',
      criteria: { a: 'Submit', __none__: 'No match' },
    },
  },
};

const visualObservation = {
  observationId: 'obs-rail-1',
  viewport: { width: 1, height: 1 },
  frames: [{ data: 'AA==', mimeType: 'image/png', capturedAt: '2026-01-01T00:00:00.000Z' }],
};

const judgeInput = {
  images: [{ data: 'AA==', mimeType: 'image/png' }],
  state: {},
  items: { ok: 'Is it ok?' },
};

const providers = [
  {
    name: 'JevDecisionEngine',
    invoke: fetch => new JevDecisionEngine({ baseURL: 'http://127.0.0.1:8765', fetch }).decide(decisionRequest),
  },
  {
    name: 'JevDecisionEngine (Workers AI)',
    invoke: fetch =>
      new JevDecisionEngine({
        baseURL: 'https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/cloudflare/clef-flash',
        apiKey: 'cf-rail-token',
        fetch,
      }).decide(decisionRequest),
  },
  {
    name: 'OpenAIDecisionEngine',
    invoke: fetch =>
      new OpenAIDecisionEngine({
        baseURL: 'http://127.0.0.1:8765/v1',
        model: 'rail-model',
        fetch,
      }).decide(decisionRequest),
  },
  {
    name: 'ChatCompletionsImageUnderstanding',
    invoke: fetch =>
      new ChatCompletionsImageUnderstanding({
        baseURL: 'http://127.0.0.1:8765/v1',
        model: 'rail-vision',
        fetch,
      }).describe(visualObservation),
  },
  {
    name: 'SystemOneScreenJudge',
    invoke: fetch =>
      new SystemOneScreenJudge({
        baseURL: 'http://127.0.0.1:8765',
        model: 'rail-judge',
        fetch,
      }).judge(judgeInput),
  },
];

describe('Provider error boundary rails', () => {
  test('all provider error boundaries preserve existing BrowserError instances verbatim', async () => {
    const preservedCases = [
      {
        label: 'non-retryable CONFIG',
        makeError: () => new BrowserError('CONFIG', 'Synthetic configuration requirement.', { retryable: false }),
        expectedCode: 'CONFIG',
        expectedRetryable: false,
      },
      {
        label: 'non-retryable PROVIDER_ERROR',
        makeError: () => new BrowserError('PROVIDER_ERROR', 'Synthetic non-retryable provider failure.', { retryable: false }),
        expectedCode: 'PROVIDER_ERROR',
        expectedRetryable: false,
      },
      {
        label: 'INVALID_DECISION',
        makeError: () => new BrowserError('INVALID_DECISION', 'Synthetic invalid decision.', { retryable: false }),
        expectedCode: 'INVALID_DECISION',
        expectedRetryable: false,
      },
    ];

    for (const provider of providers) {
      for (const testCase of preservedCases) {
        const thrown = testCase.makeError();
        await assert.rejects(
          () =>
            provider.invoke(async () => {
              throw thrown;
            }),
          error => {
            assert.equal(error, thrown, `${provider.name} must rethrow the original ${testCase.label} BrowserError`);
            assert.equal(error.code, testCase.expectedCode);
            assert.equal(error.retryable, testCase.expectedRetryable);
            assert.equal(error.message, thrown.message);
            return true;
          },
          `${provider.name} failed to preserve ${testCase.label}`,
        );
      }
    }
  });

  test('all provider error boundaries wrap ordinary transport errors as PROVIDER_ERROR', async () => {
    for (const provider of providers) {
      await assert.rejects(
        () =>
          provider.invoke(async () => {
            throw new TypeError('synthetic network down');
          }),
        error => {
          assert.ok(error instanceof BrowserError, `${provider.name} must wrap transport error in BrowserError`);
          assert.equal(error.code, 'PROVIDER_ERROR', `${provider.name} must classify transport error as PROVIDER_ERROR`);
          return true;
        },
        `${provider.name} failed to wrap transport error`,
      );
    }
  });
});
