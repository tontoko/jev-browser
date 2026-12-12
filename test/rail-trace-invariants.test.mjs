import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { TraceFaultScope, createFaultScope, diffStates, sanitizeUrl } from '../dist/trace.js';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, items) {
  return items[Math.floor(rng() * items.length)];
}

function randomAlphaNum(rng, minLen, maxLen) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = '';
  for (let i = 0; i < len; i += 1) out += chars[Math.floor(rng() * chars.length)];
  return out;
}

function randomJson(rng, depth = 0) {
  if (depth >= 3) {
    const kind = Math.floor(rng() * 4);
    if (kind === 0) return null;
    if (kind === 1) return rng() < 0.5;
    if (kind === 2) return Math.floor(rng() * 1000) - 500;
    return `val_${randomAlphaNum(rng, 2, 10)}`;
  }
  const kind = Math.floor(rng() * 6);
  if (kind < 4) return randomJson(rng, 3);
  if (kind === 4) {
    const len = Math.floor(rng() * 4);
    return Array.from({ length: len }, () => randomJson(rng, depth + 1));
  }
  const keyCount = 1 + Math.floor(rng() * 4);
  const obj = {};
  for (let i = 0; i < keyCount; i += 1) {
    obj[`k${i}_${randomAlphaNum(rng, 2, 5)}`] = randomJson(rng, depth + 1);
  }
  return obj;
}

describe('Trace invariant & property-based rails (PBT)', () => {
  test('PBT: diffStates is strictly reflexive across 150 randomized nested JSON states', () => {
    const rng = createRng(0x54524143);
    for (let i = 0; i < 150; i += 1) {
      const value = randomJson(rng);
      const clone = structuredClone(value);
      assert.deepEqual(diffStates(value, value), [], `iteration ${i}: diffStates(v, v) must be empty`);
      assert.deepEqual(diffStates(value, clone), [], `iteration ${i}: diffStates(v, clone(v)) must be empty`);
    }
  });

  test('PBT: diffStates reports exact nested mismatch, missing, and unexpected paths (150 cases)', () => {
    const rng = createRng(0x44494646);
    for (let i = 0; i < 150; i += 1) {
      const section = `sec_${randomAlphaNum(rng, 2, 5)}`;
      const field = `fld_${randomAlphaNum(rng, 2, 5)}`;
      const missingKey = `miss_${randomAlphaNum(rng, 2, 5)}`;
      const extraKey = `extra_${randomAlphaNum(rng, 2, 5)}`;
      const idx = Math.floor(rng() * 3);
      const baseItems = [0, 1, 2].map(n => ({ id: n, label: `item-${n}-${randomAlphaNum(rng, 2, 4)}` }));

      const expected = {
        [section]: {
          [field]: `expected-${i}`,
          [missingKey]: true,
          items: structuredClone(baseItems),
        },
      };
      const observed = {
        [section]: {
          [field]: `observed-${i}`,
          [extraKey]: 42,
          items: baseItems.map((item, j) => (j === idx ? { ...item, label: `mutated-${i}` } : item)),
        },
      };

      const diffs = diffStates(expected, observed);
      const byPath = new Map(diffs.map(d => [d.path, d]));

      assert.equal(byPath.get(`${section}.${field}`)?.reason, 'mismatch', `iteration ${i}: nested object mismatch path`);
      assert.equal(byPath.get(`${section}.${missingKey}`)?.reason, 'missing', `iteration ${i}: nested missing path`);
      assert.equal(byPath.get(`${section}.${extraKey}`)?.reason, 'unexpected', `iteration ${i}: nested unexpected path`);
      assert.equal(
        byPath.get(`${section}.items[${idx}].label`)?.reason,
        'mismatch',
        `iteration ${i}: nested array element mismatch path`,
      );
    }
  });

  test('PBT: diffStates redacts secrets and enforces the 50-item diff bound', () => {
    const rng = createRng(0x52454444);
    for (let i = 0; i < 40; i += 1) {
      const token = `sk_live_${randomAlphaNum(rng, 20, 28)}`;
      const keyVal = `plain-secret-${i}-${randomAlphaNum(rng, 6, 10)}`;
      const diffs = diffStates(
        { auth: `Bearer ${token}`, credentials: { apiKey: keyVal, password: `pw-${i}` } },
        { auth: 'Bearer other' },
      );
      const serialized = JSON.stringify(diffs);
      assert.equal(serialized.includes(token), false, `iteration ${i}: token leaked in diffStates`);
      assert.equal(serialized.includes(keyVal), false, `iteration ${i}: apiKey leaked in diffStates`);
      assert.equal(serialized.includes(`pw-${i}`), false, `iteration ${i}: password leaked in diffStates`);
    }

    const wideExpected = Object.fromEntries(Array.from({ length: 120 }, (_, n) => [`k${String(n).padStart(3, '0')}`, n]));
    const wideObserved = Object.fromEntries(Array.from({ length: 120 }, (_, n) => [`k${String(n).padStart(3, '0')}`, n + 1]));
    const boundedDiffs = diffStates(wideExpected, wideObserved);
    assert.equal(boundedDiffs.length, 50, 'diffStates must cap output at 50 diffs');
  });

  test('PBT: sanitizeUrl strips credentials, query secrets, and fragments and is idempotent (150 cases)', () => {
    const rng = createRng(0x53414e55);
    const protocols = ['http:', 'https:', 'ws:', 'wss:'];
    const queryKeys = ['token', 'api_key', 'access_token', 'secret', 'password', 'session_id', 'sig'];

    for (let i = 0; i < 150; i += 1) {
      const proto = pick(rng, protocols);
      const user = `u${randomAlphaNum(rng, 4, 8)}`;
      const pass = `p${randomAlphaNum(rng, 8, 16)}`;
      const host = `app-${randomAlphaNum(rng, 3, 6).toLowerCase()}.example.test`;
      const slug = `step/${randomAlphaNum(rng, 3, 8)}`;
      const qKey = pick(rng, queryKeys);
      const qSecret = `sk_live_${randomAlphaNum(rng, 18, 26)}`;
      const fragSecret = `frag_${randomAlphaNum(rng, 10, 18)}`;

      const raw = `${proto}//${user}:${pass}@${host}/${slug}?${qKey}=${qSecret}&page=1#${fragSecret}`;
      const sanitized = sanitizeUrl(raw);
      const sanitizedTwice = sanitizeUrl(sanitized);

      assert.equal(sanitized, `${proto}//${host}/${slug}`, `iteration ${i}: expected clean origin+path`);
      assert.equal(sanitized.includes(user), false, `iteration ${i}: username leaked`);
      assert.equal(sanitized.includes(pass), false, `iteration ${i}: password leaked`);
      assert.equal(sanitized.includes(qSecret), false, `iteration ${i}: query secret leaked`);
      assert.equal(sanitized.includes(fragSecret), false, `iteration ${i}: fragment secret leaked`);
      assert.equal(sanitizedTwice, sanitized, `iteration ${i}: sanitizeUrl must be idempotent`);
    }

    assert.equal(sanitizeUrl('   '), '');
    const malformedToken = `sk_live_${randomAlphaNum(rng, 20, 24)}`;
    const malformed = sanitizeUrl(`not a url/${malformedToken}?api_key=leak#hash`);
    assert.equal(malformed.includes(malformedToken), false, 'malformed URL must redact secret tokens');
    assert.equal(malformed.includes('leak'), false, 'malformed URL must strip query string');
    assert.equal(malformed.includes('hash'), false, 'malformed URL must strip fragment');
    assert.equal(sanitizeUrl('about:blank?secret=1#frag'), 'about:blank');
  });

  test('PBT: TraceFaultScope enforces LIFO cleanup, partial-error reporting, idempotence, and redaction (50 cases)', async () => {
    const rng = createRng(0x4641554c);
    for (let i = 0; i < 50; i += 1) {
      const scope = createFaultScope();
      assert.ok(scope instanceof TraceFaultScope);
      const count = 2 + Math.floor(rng() * 12);
      const executed = [];
      const failingIndices = new Set();
      const secrets = [];

      for (let idx = 0; idx < count; idx += 1) {
        const shouldFail = rng() < 0.35 || (idx === count - 1 && failingIndices.size === 0);
        const secret = `sk_live_${randomAlphaNum(rng, 20, 26)}`;
        if (shouldFail) {
          failingIndices.add(idx);
          secrets.push(secret);
        }
        const isAsync = rng() < 0.5;
        scope.addDisposer(
          async () => {
            if (isAsync) await Promise.resolve();
            executed.push(idx);
            if (shouldFail) {
              throw new Error(`teardown failed with Bearer ${secret}`);
            }
          },
          `fault-${idx}?token=${secret}`,
        );
      }

      assert.equal(scope.size, count);
      assert.equal(scope.disposed, false);

      // Concurrent and subsequent dispose() calls must be strictly idempotent.
      const [resA, resB] = await Promise.all([scope.dispose(), scope.dispose()]);
      const resC = await scope.dispose();
      assert.strictEqual(resA, resB, `iteration ${i}: concurrent dispose must return shared result`);
      assert.strictEqual(resA, resC, `iteration ${i}: sequential dispose must return shared result`);
      assert.equal(scope.disposed, true);
      assert.equal(scope.size, 0);

      const expectedOrder = Array.from({ length: count }, (_, k) => count - 1 - k);
      assert.deepEqual(executed, expectedOrder, `iteration ${i}: disposers must run in strict LIFO order`);

      assert.equal(resA.total, count);
      assert.equal(resA.cleaned, count - failingIndices.size);
      assert.equal(resA.errors.length, failingIndices.size);
      assert.equal(resA.status, failingIndices.size === 0 ? 'clean' : 'partial-error');

      const serializedErrors = JSON.stringify(resA.errors);
      for (const secret of secrets) {
        assert.equal(serializedErrors.includes(secret), false, `iteration ${i}: secret leaked in FaultCleanupResult.errors`);
      }

      // Post-dispose mutations must fail closed with BrowserError('CLOSED').
      assert.throws(
        () => scope.addDisposer(() => {}),
        err => err?.code === 'CLOSED',
        `iteration ${i}: addDisposer after dispose must fail with CLOSED`,
      );
      await assert.rejects(
        () => scope.routePage({ route: async () => {}, unroute: async () => {} }, 'https://example.test', () => {}),
        err => err?.code === 'CLOSED',
        `iteration ${i}: routePage after dispose must fail with CLOSED`,
      );
    }

    // Clean-path verification with zero errors.
    const cleanScope = createFaultScope();
    const order = [];
    cleanScope.addDisposer(() => { order.push('first'); }, 'first');
    cleanScope.addDisposer(async () => { order.push('second'); }, 'second');
    const cleanResult = await cleanScope.dispose();
    assert.equal(cleanResult.status, 'clean');
    assert.equal(cleanResult.total, 2);
    assert.equal(cleanResult.cleaned, 2);
    assert.deepEqual(cleanResult.errors, []);
    assert.deepEqual(order, ['second', 'first']);
  });
});
