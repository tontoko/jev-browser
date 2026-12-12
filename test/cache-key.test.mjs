import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CachedDecisionEngine,
  MemoryDecisionCache,
  normalizeURLForCache,
  normalizeTextForCache,
  normalizedCacheKey,
} from '../dist/index.js';
import { compareSemanticWork } from '../dist/semantic.js';

test('cache key normalization collapses dynamic ports, UUIDs, ULIDs, CSRF/JWT tokens, and dates', () => {
  const urlA = 'http://127.0.0.1:41234/lessons/550e8400-e29b-41d4-a716-446655440000/edit?csrf=abc123xyz789&tab=main&ts=1796087196';
  const urlB = 'http://127.0.0.1:59876/lessons/6ba7b810-9dad-11d1-80b4-00c04fd430c8/edit?tab=main&csrf=zzz999qqq111&ts=1799999999';
  assert.equal(normalizeURLForCache(urlA), normalizeURLForCache(urlB));
  assert.equal(normalizeURLForCache(urlA), 'http://127.0.0.1:<port>/lessons/<uuid>/edit?tab=main');

  const textA = 'Session 01M8QHEBCD7V3KH182G6SDB2SN on 2026-12-01 09:30 csrf=abcdef0123456789abcdef0123456789 token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const textB = 'Session 01M8ZZZZZZZZZZZZZZZZZZZZZZ on 2026-12-31 18:45 csrf=99999999999999999999999999999999 token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI5OTk5OTk5OSJ9.DifferentSignatureValueHere1234567890';
  assert.equal(normalizeTextForCache(textA), normalizeTextForCache(textB));

  const keyA = normalizedCacheKey({ url: urlA, text: '予約日: 2026年12月1日', nonce: 'abcdef0123456789abcdef0123456789' });
  const keyB = normalizedCacheKey({ nonce: '11111111111111111111111111111111', text: '予約日: 2027年1月15日', url: urlB });
  assert.equal(keyA, keyB);
});

test('CachedDecisionEngine hits cache across volatile URLs/dates/tokens and misses when criteria change', async () => {
  let innerCalls = 0;
  const inner = {
    async decide(req) {
      innerCalls++;
      const firstKey = Object.keys(req.questions.action.criteria)[0];
      return { answers: { action: { choice: firstKey, confidence: 0.95 } }, model: 'test-model', usage: { input_tokens: 100, output_tokens: 10 } };
    },
  };
  const cached = new CachedDecisionEngine(inner, { store: new MemoryDecisionCache() });
  const baseReq = (port, uuid, date) => ({
    state: {
      task: 'Save booking',
      page: { url: `http://localhost:${port}/bookings/${uuid}`, title: `Booking ${date}`, texts: [{ text: `CSRF: ${uuid}` }] },
    },
    questions: { action: { type: 'choice', instructions: 'pick', criteria: { a0: 'Save', a1: 'Cancel' } } },
  });

  const r1 = await cached.decide(baseReq(31001, '550e8400-e29b-41d4-a716-446655440000', '2026-12-01'));
  const r2 = await cached.decide(baseReq(58999, '6ba7b810-9dad-11d1-80b4-00c04fd430c8', '2026-12-02'));
  assert.equal(innerCalls, 1);
  assert.equal(cached.stats.hits, 1);
  assert.equal(cached.stats.misses, 1);
  assert.equal(r1.answers.action.choice, 'a0');
  assert.equal(r2.answers.action.choice, 'a0');
  assert.equal(r2.usage.input_tokens, 0);

  // If criteria changed so cached choice 'a0' is no longer valid, it must not return stale choice.
  const changedReq = {
    state: baseReq(58999, '6ba7b810-9dad-11d1-80b4-00c04fd430c8', '2026-12-02').state,
    questions: { action: { type: 'choice', instructions: 'pick', criteria: { b0: 'Confirm', b1: 'Back' } } },
  };
  const r3 = await cached.decide(changedReq);
  assert.equal(innerCalls, 2);
  assert.equal(r3.answers.action.choice, 'b0');
});

test('CachedDecisionEngine bypasses cache for semantic compare_* and source_* requests across differing dates, times, UUIDs, and tokens', async () => {
  let innerCalls = 0;
  const inner = {
    async decide(req) {
      innerCalls++;
      const answers = {};
      for (const [id, q] of Object.entries(req.questions)) {
        if (id.startsWith('compare_')) {
          const actualEvidence = JSON.stringify(req.state?.page?.comparisons?.[id] ?? {});
          const isMatch = actualEvidence.includes('2026-01-15')
            || actualEvidence.includes('09:30')
            || actualEvidence.includes('550e8400-e29b-41d4-a716-446655440000')
            || actualEvidence.includes('abcdef0123456789abcdef0123456789');
          answers[id] = { choice: isMatch ? 'equivalent' : 'different', confidence: 0.99 };
        } else if (id.startsWith('source_')) {
          const firstCandidate = Object.keys(q.criteria).find(k => k.startsWith('candidate_')) ?? '__none__';
          answers[id] = { choice: firstCandidate, confidence: 0.99 };
        }
      }
      return { answers, model: 'test-semantic', usage: { input_tokens: 10, output_tokens: 5 } };
    },
  };
  const store = new MemoryDecisionCache();
  const cached = new CachedDecisionEngine(inner, { store });
  const signal = new AbortController().signal;

  const pairs = [
    ['2026-01-15', 'Jan 15, 2026', '1999-12-31'],
    ['09:30', '9:30 AM', '18:45'],
    ['550e8400-e29b-41d4-a716-446655440000', 'booking 550e8400-e29b-41d4-a716-446655440000', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'],
    ['abcdef0123456789abcdef0123456789', 'token abcdef0123456789abcdef0123456789', '11111111111111111111111111111111'],
  ];

  for (const [matchingActual, expected, contradictingActual] of pairs) {
    const [passRes] = await compareSemanticWork(
      undefined,
      [{ evidence: { sourceId: 't0', frame: 0, role: 'text', text: matchingActual, context: matchingActual }, expected, threshold: 0.8, sourceThreshold: 0.8 }],
      cached,
      signal,
      50,
    );
    assert.equal(passRes.status, 'passed');

    const [failRes] = await compareSemanticWork(
      undefined,
      [{ evidence: { sourceId: 't0', frame: 0, role: 'text', text: contradictingActual, context: contradictingActual }, expected, threshold: 0.8, sourceThreshold: 0.8 }],
      cached,
      signal,
      50,
    );
    assert.equal(failRes.status, 'failed');
  }

  // source_* binding requests must also bypass cache
  const snapA = {
    id: 's1', url: 'http://127.0.0.1:4000/a', title: 'A', elements: [], scroll: { y: 0, maxY: 0, height: 720 },
    truncated: false, truncatedTexts: false, truncatedElements: false,
    texts: [{ id: 't0', frame: 0, role: 'text', text: '2026-01-15', context: 'Date 2026-01-15' }],
  };
  const snapB = {
    ...snapA, id: 's2',
    texts: [{ id: 't0', frame: 0, role: 'text', text: '1999-12-31', context: 'Date 1999-12-31' }],
  };
  const [srcPass] = await compareSemanticWork(snapA, [{ description: 'booking date', expected: 'Jan 15, 2026', threshold: 0.8, sourceThreshold: 0.8 }], cached, signal, 50);
  const [srcFail] = await compareSemanticWork(snapB, [{ description: 'booking date', expected: 'Jan 15, 2026', threshold: 0.8, sourceThreshold: 0.8 }], cached, signal, 50);
  assert.equal(srcPass.status, 'passed');
  assert.equal(srcFail.status, 'failed');
  assert.equal(cached.stats.hits, 0);
  assert.equal(store.size, 0);
  assert.equal(innerCalls, pairs.length * 2 + 4);
});

test('normalizeURLForCache and normalizeTextForCache canonicalize numeric path segments, tracking params, and whitespace with opt-out flags', () => {
  const urlA = 'https://app.example/customers/1042/edit?utm_source=a&UTM_MEDIUM=email&fbclid=1&tab=info&page=2';
  const urlB = 'https://app.example/customers/9876/edit?gclid=2&mc_cid=3&mc_eid=4&tab=info&page=2';
  assert.equal(normalizeURLForCache(urlA), normalizeURLForCache(urlB));
  assert.equal(normalizeURLForCache(urlA), 'https://app.example/customers/<id>/edit?page=2&tab=info');
  // Idempotent on normalized output
  assert.equal(normalizeURLForCache(normalizeURLForCache(urlA)), normalizeURLForCache(urlA));

  // Preserve non-numeric version segments and numeric query parameter values
  assert.notEqual(
    normalizeURLForCache('https://app.example/v2/customers/1042'),
    normalizeURLForCache('https://app.example/v3/customers/1042'),
  );
  assert.equal(normalizeURLForCache('https://app.example/v2/customers/1042'), 'https://app.example/v2/customers/<id>');
  assert.notEqual(
    normalizeURLForCache('https://app.example/customers/1042?page=2'),
    normalizeURLForCache('https://app.example/customers/1042?page=3'),
  );

  // Opt-out flags
  assert.equal(
    normalizeURLForCache('https://app.example/customers/1042/edit', { normalizeNumericPathSegments: false }),
    'https://app.example/customers/1042/edit',
  );
  assert.equal(
    normalizeURLForCache('https://app.example/customers/1042/edit?utm_source=mail&fbclid=1', { stripTrackingParams: false }),
    'https://app.example/customers/<id>/edit?fbclid=1&utm_source=mail',
  );

  // Whitespace normalization and opt-out
  assert.equal(
    normalizeTextForCache('Fill  the student name and submit.'),
    normalizeTextForCache('  Fill the student name and submit. '),
  );
  assert.equal(
    normalizeTextForCache('  Fill  the student name and submit. ', { normalizeWhitespace: false }),
    '  Fill  the student name and submit. ',
  );
});

test('CachedDecisionEngine hits cache across numeric path IDs and tracking query parameters', async () => {
  let innerCalls = 0;
  const inner = {
    async decide(req) {
      innerCalls++;
      const firstKey = Object.keys(req.questions.action.criteria)[0];
      return { answers: { action: { choice: firstKey, confidence: 0.95 } }, model: 'test-model' };
    },
  };
  const cached = new CachedDecisionEngine(inner, { store: new MemoryDecisionCache() });
  const makeReq = (url, task) => ({
    state: { task, page: { url, title: 'Edit Customer', texts: [] } },
    questions: { action: { type: 'choice', instructions: task, criteria: { a0: 'Save' } } },
  });
  await cached.decide(makeReq('https://app.example/customers/1042/edit?utm_source=email&fbclid=abc&tab=info', 'Save  customer'));
  await cached.decide(makeReq('https://app.example/customers/9876/edit?gclid=xyz&mc_cid=123&mc_eid=456&tab=info', '  Save customer '));
  assert.equal(innerCalls, 1);
  assert.equal(cached.stats.hits, 1);
});
