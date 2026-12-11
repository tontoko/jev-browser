import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { formatCompactSnapshot } from '../dist/compact.js';
import { redactSecrets, redactString } from '../dist/redact.js';
import { policyDenies } from '../dist/redirect-guard.js';
import { evaluateSafetyPolicy, globToRegExp, matchesAllowedDomain } from '../dist/safety-policy.js';
import { BrowserError } from '../dist/errors.js';
import { parseTrace } from '../dist/trace.js';
import { pageFingerprint } from '../dist/trajectory.js';
import { OpenAIDecisionEngine } from '../dist/openai-decision.js';
import { SystemOneScreenJudge, judgeFromScreen } from '../dist/screen-judge.js';
import { CachedDecisionEngine, MemoryDecisionCache } from '../dist/cache-key.js';
import { verifyReadback } from '../dist/completion.js';
import { flattenInputs, privateFilter } from '../dist/bindings.js';
import { publicURL } from '../dist/observation.js';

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

describe('Deterministic property-based rails (PBT)', () => {
  test('PBT: SafetyPolicy blocks 200 randomized disallowed origins, payment paths, and destructive requests', () => {
    const rng = createRng(0x504f4c4b);
    const policy = {
      allowedOrigins: ['app.example.test', '*.preview.example.test'],
      blockedUrlPatterns: ['*checkout*', '*stripe.com*', '*/billing/*'],
      blockedRequests: [{ method: 'DELETE', urlPattern: '**/users/**' }],
    };
    const evilHosts = ['evil.com', 'example.test.attacker.io', 'app.example.test.evil.org', '127.0.0.1', 'checkout.stripe.com'];
    const schemes = ['http://', 'https://', 'HTTP://', 'HTTPS://', 'javascript:', 'file:///', 'data:text/html,'];

    for (let i = 0; i < 200; i += 1) {
      const scheme = pick(rng, schemes);
      const host = pick(rng, evilHosts);
      const slug = randomAlphaNum(rng, 3, 12);
      const url = scheme.startsWith('http') || scheme.startsWith('HTTP') ? `${scheme}${host}/${slug}` : `${scheme}${slug}`;
      const reason = evaluateSafetyPolicy(policy, { url, isNavigation: true });
      assert.ok(reason, `iteration ${i}: expected block for ${url}`);

      const deleteUrl = `https://app.example.test/api/users/${slug}?q=${randomAlphaNum(rng, 2, 6)}`;
      assert.ok(evaluateSafetyPolicy(policy, { url: deleteUrl, method: pick(rng, ['DELETE', 'delete', 'Delete']) }));
      assert.equal(evaluateSafetyPolicy(policy, { url: deleteUrl, method: 'GET' }), undefined);
    }
  });

  test('PBT: redactString removes secrets and is strictly idempotent over 200 randomized payloads', () => {
    const rng = createRng(0x52454441);
    const generators = [
      () => `Bearer ${randomAlphaNum(rng, 16, 40)}`,
      () => `sk-live-${randomAlphaNum(rng, 20, 36)}`,
      () => `ghp_${randomAlphaNum(rng, 24, 36)}`,
      () => `AKIA${randomAlphaNum(rng, 16, 16).toUpperCase()}`,
      () => `eyJ${randomAlphaNum(rng, 12, 20)}.${randomAlphaNum(rng, 12, 20)}.${randomAlphaNum(rng, 12, 20)}`,
    ];

    for (let i = 0; i < 200; i += 1) {
      const secret = pick(rng, generators)();
      const prefix = randomAlphaNum(rng, 0, 16);
      const suffix = randomAlphaNum(rng, 0, 16);
      const payload = `${prefix} ${secret} ${suffix}`;
      const once = redactString(payload);
      const twice = redactString(once);
      assert.equal(once.includes(secret), false, `iteration ${i}: secret survived redaction`);
      assert.equal(twice, once, `iteration ${i}: redactString violated idempotency`);
    }
  });

  test('PBT: redactSecrets preserves benign structure, never mutates input, and removes nested secrets (150 cases)', () => {
    const rng = createRng(0x53454352);
    for (let i = 0; i < 150; i += 1) {
      const secret = `sk-test-${randomAlphaNum(rng, 20, 28)}`;
      const benign = `label-${randomAlphaNum(rng, 4, 12)}`;
      const count = Math.floor(rng() * 1000);
      const original = {
        meta: { count, active: i % 2 === 0, benign },
        items: [{ raw: `auth=${secret}`, safe: benign }],
      };
      const snapshotBefore = JSON.stringify(original);
      const redacted = redactSecrets(original);

      assert.equal(JSON.stringify(original), snapshotBefore, `iteration ${i}: input was mutated`);
      assert.equal(JSON.stringify(redacted).includes(secret), false, `iteration ${i}: nested secret leaked`);
      assert.deepEqual(redacted.meta, original.meta, `iteration ${i}: benign metadata altered`);
      assert.equal(redacted.items[0].safe, benign);
    }
  });

  test('PBT: globToRegExp escapes all regex metacharacters safely across 150 adversarial patterns', () => {
    const rng = createRng(0x474c4f42);
    const metaChars = ['.', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'];
    for (let i = 0; i < 150; i += 1) {
      const a = randomAlphaNum(rng, 2, 6);
      const b = randomAlphaNum(rng, 2, 6);
      const m = pick(rng, metaChars);
      const pattern = `*/${a}${m}${b}*`;
      const re = globToRegExp(pattern);
      assert.equal(re.test(`https://example.com/${a}${m}${b}/tail`), true, `iteration ${i}: literal ${m} must match`);
    }
  });

  test('PBT: formatCompactSnapshot and pageFingerprint are deterministic and respect bounds (100 randomized trees)', () => {
    const rng = createRng(0x434f4d50);
    const roles = ['button', 'link', 'textbox', 'checkbox', 'heading'];
    for (let i = 0; i < 100; i += 1) {
      const count = 1 + Math.floor(rng() * 25);
      const elements = Array.from({ length: count }, (_, idx) => ({
        id: `e${idx + 1}`,
        frame: 0,
        role: pick(rng, roles),
        name: `${pick(rng, ['Submit', 'Cancel', 'Next', 'Search'])} ${randomAlphaNum(rng, 3, 14)}`,
        tag: 'button',
        disabled: rng() < 0.2,
        visible: true,
        interactive: true,
      }));
      const snapshot = {
        url: `https://app.example.test/step/${i}`,
        title: `Step ${i}`,
        truncated: false,
        elements,
        texts: elements.map(e => ({ role: 'text', text: e.name })),
      };

      const compactA = formatCompactSnapshot(snapshot);
      const compactB = formatCompactSnapshot(snapshot);
      assert.deepEqual(compactA, compactB, `iteration ${i}: formatCompactSnapshot must be deterministic`);
      assert.equal(compactA.compact.includes('@undefined'), false, `iteration ${i}: formatCompactSnapshot must never render @undefined`);
      for (let idx = 0; idx < count; idx += 1) {
        assert.ok(
          compactA.compact.includes(`@e${idx + 1} `),
          `iteration ${i}: formatCompactSnapshot missing @e${idx + 1}`,
        );
      }

      const fpA = pageFingerprint(snapshot);
      const fpB = pageFingerprint(snapshot);
      assert.equal(fpA, fpB, `iteration ${i}: pageFingerprint must be deterministic`);
      assert.ok(typeof fpA === 'string' && fpA.length > 0);
    }
  });

  test('PBT: OpenAIDecisionEngine rejects 100 randomized bare-string, omitted, and out-of-range confidences', async () => {
    const rng = createRng(0x4f50454e);
    const req = { state: { task: 'pbt' }, questions: { q: { type: 'choice', instructions: 'pick', criteria: { a: 'A', b: 'B' } } } };
    for (let i = 0; i < 100; i += 1) {
      const mode = i % 4;
      let content;
      if (mode === 0) content = JSON.stringify({ answers: { q: 'a' } });
      else if (mode === 1) content = JSON.stringify({ answers: { q: { choice: 'a' } } });
      else if (mode === 2) content = JSON.stringify({ answers: { q: { choice: 'a', confidence: -(0.001 + rng() * 100) } } });
      else content = JSON.stringify({ answers: { q: { choice: 'a', confidence: 1.001 + rng() * 100 } } });
      const eng = new OpenAIDecisionEngine({
        baseURL: 'http://127.0.0.1:9/v1',
        model: 'pbt-model',
        fetch: async () => new Response(JSON.stringify({ model: 'pbt-model', choices: [{ message: { content } }] }), { status: 200 }),
      });
      await assert.rejects(() => eng.decide(req), err => err.code === 'INVALID_DECISION', `iteration ${i}: expected INVALID_DECISION for ${content}`);
    }
  });

  test('PBT: SystemOneScreenJudge and judgeFromScreen reject 100 randomized out-of-range/non-finite probabilities', async () => {
    const rng = createRng(0x5343524e);
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=';
    const screen = {
      observationId: 'obs-pbt', viewport: { width: 1, height: 1 }, navigated: false,
      frames: [{ mimeType: 'image/png', data: png, capturedAt: '2026-01-01T00:00:00.000Z', elapsedMs: 1 }],
      action: { id: 'look-pbt', kind: 'look', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 1, outcome: 'observed' },
    };
    for (let i = 0; i < 100; i += 1) {
      const bad = i % 3 === 0 ? -(0.001 + rng() * 50) : i % 3 === 1 ? 1.001 + rng() * 100 : pick(rng, [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
      await assert.rejects(
        () => judgeFromScreen(screen, { items: { check: 'Valid?' } }, { judge: { judge: async () => ({ probabilities: { check: bad } }) } }),
        err => err.code === 'INVALID_DECISION',
        `iteration ${i}: judgeFromScreen must reject ${bad}`,
      );
      if (Number.isFinite(bad)) {
        const sys = new SystemOneScreenJudge({
          baseURL: 'http://127.0.0.1:9/',
          model: 'pbt',
          fetch: async () => new Response(JSON.stringify({ answers: { check: { noul: bad } } }), { status: 200 }),
        });
        await assert.rejects(
          () => sys.judge({ images: [{ data: png, mimeType: 'image/png' }], state: {}, items: { check: 'Valid?' } }),
          err => err.code === 'INVALID_DECISION',
          `iteration ${i}: SystemOneScreenJudge must reject ${bad}`,
        );
      }
    }
  });

  test('PBT: CachedDecisionEngine always bypasses semantic compare_*/source_* requests and caches action requests (100 cases)', async () => {
    const rng = createRng(0x43414348);
    let innerCalls = 0;
    const inner = {
      async decide(req) {
        innerCalls += 1;
        const answers = Object.fromEntries(Object.entries(req.questions).map(([id, q]) => [id, { choice: Object.keys(q.criteria)[0], confidence: 0.9 }]));
        return { answers, model: 'pbt' };
      },
    };
    const store = new MemoryDecisionCache();
    const cached = new CachedDecisionEngine(inner, { store });
    for (let i = 0; i < 100; i += 1) {
      const year = 1990 + Math.floor(rng() * 40);
      const month = String(1 + Math.floor(rng() * 12)).padStart(2, '0');
      const day = String(1 + Math.floor(rng() * 28)).padStart(2, '0');
      const qKey = i % 2 === 0 ? `compare_${i % 3}` : `source_${i % 3}`;
      await cached.decide({
        state: { task: 'semantic', date: `${year}-${month}-${day}` },
        questions: { [qKey]: { type: 'choice', instructions: `Date ${year}-${month}-${day}`, criteria: { equivalent: 'eq', different: 'diff' } } },
      });
    }
    assert.equal(innerCalls, 100);
    assert.equal(cached.stats.hits, 0);
    assert.equal(store.size, 0);

    // Volatile action requests still hit the normalized cache
    const actionReq = (port, day) => ({
      state: { task: 'Save', page: { url: `http://127.0.0.1:${port}/form`, title: `Day 2026-01-${day}` } },
      questions: { action: { type: 'choice', instructions: 'pick', criteria: { a0: 'Save', a1: 'Cancel' } } },
    });
    await cached.decide(actionReq(41000, '10'));
    await cached.decide(actionReq(49999, '25'));
    assert.equal(cached.stats.hits, 1);
    assert.equal(store.size, 1);
  });

  test('PBT: verifyReadback rejects __none__ whenever an unclaimed source matches the input field (100 randomized records)', async () => {
    const rng = createRng(0x52454144);
    const fields = ['name', 'phone', 'city', 'company', 'department', 'firstName'];
    for (let i = 0; i < 100; i += 1) {
      const field = pick(rng, fields);
      const email = `user${i}@example.invalid`;
      const expectedVal = `Expected-${randomAlphaNum(rng, 4, 8)}`;
      const wrongVal = `Wrong-${randomAlphaNum(rng, 4, 8)}`;
      const displayLabel = field.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
      const inputs = flattenInputs({ email, [field]: expectedVal }).map(item => ({ ...item, applied: true }));
      const snapshot = {
        id: `snap-${i}`, url: 'https://example.invalid/new', title: 'Record', elements: [],
        scroll: { y: 0, maxY: 0, height: 720 }, truncated: false, truncatedTexts: false, truncatedElements: false,
        texts: [
          { id: 'email', frame: 0, text: email, context: `Email ${email}`, role: 'definition' },
          { id: 'conflict', frame: 0, text: wrongVal, context: `${displayLabel} ${wrongVal}`, role: 'definition' },
        ],
        records: [{ id: `rec-${i}`, frame: 0, textIds: ['email', 'conflict'], context: `Email ${email} ${displayLabel} ${wrongVal}`, readOnly: true }],
      };
      const rejected = await verifyReadback(
        new Map(), snapshot, 'Create record', inputs,
        async () => ({ answers: { completion: { choice: 'complete', confidence: 1 }, read_0: { choice: 'email', confidence: 1 }, read_1: { choice: '__none__', confidence: 1 } } }),
      );
      assert.equal(rejected, undefined, `iteration ${i}: __none__ must not hide conflicting field ${field}`);
    }
  });

  test('PBT: allowlist scheme/port/IPv6 rules enforce exact constraints across 150 randomized URLs', () => {
    const rng = createRng(0x55524c50);
    for (let i = 0; i < 150; i += 1) {
      const port = 1000 + Math.floor(rng() * 50000);
      const otherPort = port === 8443 ? 8444 : 8443;
      const slug = randomAlphaNum(rng, 2, 10);
      const rule = `https://app.example:${port}`;
      assert.equal(matchesAllowedDomain(`https://app.example:${port}/${slug}`, [rule]), true);
      assert.equal(matchesAllowedDomain(`http://app.example:${port}/${slug}`, [rule]), false);
      assert.equal(matchesAllowedDomain(`https://app.example:${otherPort}/${slug}`, [rule]), false);
      assert.equal(matchesAllowedDomain(`http://[::1]:${port}/${slug}`, [`[::1]:${port}`]), true);
      assert.equal(matchesAllowedDomain(`http://[::1]:${otherPort}/${slug}`, [`[::1]:${port}`]), false);
    }
  });

  test('PBT: multi-pass percent-encoding and path traversal never evade blockedUrlPatterns (150 cases)', () => {
    const rng = createRng(0x454e4344);
    const policy = { blockedUrlPatterns: ['**/account/delete**', '*checkout*'] };
    const encodeChar = (ch, rounds) => {
      let out = `%${ch.charCodeAt(0).toString(16)}`;
      for (let r = 1; r < rounds; r += 1) out = out.replace(/%/g, '%25');
      return out;
    };
    for (let i = 0; i < 150; i += 1) {
      const rounds = 1 + Math.floor(rng() * 8);
      const encodedCheckout = `https://app.example/${encodeChar('c', rounds)}heckout/${randomAlphaNum(rng, 2, 6)}`;
      assert.ok(evaluateSafetyPolicy(policy, { url: encodedCheckout }), `iteration ${i}: ${rounds}-pass encoded checkout must be blocked`);

      const junk = randomAlphaNum(rng, 2, 6);
      const traversal = pick(rng, [
        `https://app.example/account//delete/${junk}`,
        `https://app.example/account/./delete/${junk}`,
        `https://app.example/${junk}/../account/delete`,
        `https://app.example/account\\delete\\${junk}`,
      ]);
      assert.ok(evaluateSafetyPolicy(policy, { url: traversal }), `iteration ${i}: traversal ${traversal} must be blocked`);

      const overEncoded = `https://app.example/${encodeChar('c', 9 + Math.floor(rng() * 3))}heckout`;
      assert.ok(evaluateSafetyPolicy(policy, { url: overEncoded }), `iteration ${i}: over-encoded URL must fail closed`);
    }
  });

  test('PBT: subresource SSRF blocks randomized private/local/metadata hosts while allowing public hosts unless strict (150 cases)', () => {
    const rng = createRng(0x53535246);
    const policy = { allowedDomains: ['https://app.example'], safetyPolicy: { allowedOrigins: ['https://app.example'] } };
    const strictPolicy = { allowedDomains: ['https://app.example'], safetyPolicy: { allowedOrigins: ['https://app.example'], enforceSubresourceOrigins: true } };
    for (let i = 0; i < 150; i += 1) {
      const a = 1 + Math.floor(rng() * 250);
      const b = 1 + Math.floor(rng() * 250);
      const privateTarget = pick(rng, [
        `http://127.0.${a}.${b}/p`,
        `http://10.${a}.${b}.1/p`,
        `http://172.${16 + Math.floor(rng() * 16)}.${a}.${b}/p`,
        `http://192.168.${a}.${b}/p`,
        `http://169.254.${a}.${b}/latest/meta-data/`,
        `http://[::1]:${1000 + a}/p`,
        `http://[fd${a.toString(16).padStart(2, '0')}::1]/p`,
        `http://metadata.google.internal/${randomAlphaNum(rng, 2, 6)}`,
      ]);
      assert.ok(policyDenies(policy, { url: privateTarget, method: 'GET', isNavigation: false }), `iteration ${i}: must block private subresource ${privateTarget}`);

      const publicCdn = `https://cdn-${randomAlphaNum(rng, 3, 6).toLowerCase()}.example.net/${randomAlphaNum(rng, 3, 8)}.js`;
      assert.equal(policyDenies(policy, { url: publicCdn, method: 'GET', isNavigation: false }), undefined);
      assert.ok(policyDenies(strictPolicy, { url: publicCdn, method: 'GET', isNavigation: false }));
    }
  });

  test('PBT: parseTrace fails closed with INVALID_ARGUMENT across 150 randomized invalid shapes, unknown kinds, and excessive step counts', () => {
    const rng = createRng(0x54524143);
    const badKinds = ['system', 'click', 'ACT', 'env', 'fault', '', 'unknown', 42, null, true];
    const invalidRoots = [null, undefined, 123, true, [], '', '{bad-json', '[]', '42', () => ({}), new Date()];

    for (const root of invalidRoots) {
      assert.throws(
        () => parseTrace(root),
        err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
      );
    }

    for (let i = 0; i < 150; i += 1) {
      const badKind = pick(rng, badKinds);
      const action = randomAlphaNum(rng, 2, 10);
      const badStepPayload = {
        init: { count: i },
        steps: [{ action, kind: badKind }],
      };
      assert.throws(
        () => parseTrace(badStepPayload),
        err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
        `iteration ${i}: unknown kind ${String(badKind)} must be rejected`,
      );

      const unknownFieldPayload = {
        init: { ok: true },
        steps: [{ action, kind: 'action', extraField: randomAlphaNum(rng, 2, 6) }],
      };
      assert.throws(
        () => parseTrace(unknownFieldPayload),
        err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
        `iteration ${i}: unknown step field must be rejected`,
      );

      const nonFinitePayload = {
        init: { n: i % 2 === 0 ? Number.NaN : Number.POSITIVE_INFINITY },
        steps: [],
      };
      assert.throws(
        () => parseTrace(nonFinitePayload),
        err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
        `iteration ${i}: non-finite number must be rejected`,
      );

      const maxSteps = 1 + Math.floor(rng() * 8);
      const tooMany = {
        init: { idx: i },
        steps: Array.from({ length: maxSteps + 1 }, (_, s) => ({ action: `act_${s}`, kind: s % 2 === 0 ? 'action' : 'environment' })),
      };
      assert.throws(
        () => parseTrace(tooMany, { maxSteps }),
        err => err instanceof BrowserError && err.code === 'INVALID_ARGUMENT',
        `iteration ${i}: step count exceeding maxSteps (${maxSteps}) must be rejected`,
      );

      // Valid trace round-trips deterministically
      const valid = {
        init: { step: 0, tag: randomAlphaNum(rng, 3, 8) },
        steps: Array.from({ length: maxSteps }, (_, s) => ({
          action: `op_${s}`,
          kind: s % 2 === 0 ? 'action' : 'environment',
          param: { v: s, token: randomAlphaNum(rng, 2, 6) },
          state: { step: s + 1 },
          actor: `actor_${s % 2}`,
        })),
        ...(i % 3 === 0 ? { fault: { name: `fault_${i}`, delayMs: 10 } } : {}),
      };
      const parsedFromObj = parseTrace(valid, { maxSteps });
      const parsedFromJson = parseTrace(JSON.stringify(valid), { maxSteps });
      assert.deepEqual(parsedFromObj, parsedFromJson, `iteration ${i}: JSON string and object parse must match`);
      assert.equal(parsedFromObj.steps.length, maxSteps);
    }
  });

  test('PBT: publicURL strips credentials, queries, and fragments across 150 randomized URLs', () => {
    const rng = createRng(0x50554255);
    const schemes = ['https', 'http'];
    for (let i = 0; i < 150; i += 1) {
      const scheme = pick(rng, schemes);
      const user = `u${randomAlphaNum(rng, 4, 10)}`;
      const pass = `p${randomAlphaNum(rng, 6, 14)}`;
      const host = `${randomAlphaNum(rng, 3, 8).toLowerCase()}.example.test`;
      const port = i % 2 === 0 ? `:${2000 + Math.floor(rng() * 40000)}` : '';
      const pathname = `/${randomAlphaNum(rng, 2, 8)}/${randomAlphaNum(rng, 2, 8)}`;
      const queryVal = `q${randomAlphaNum(rng, 6, 12)}`;
      const hashVal = `h${randomAlphaNum(rng, 4, 10)}`;
      const raw = `${scheme}://${user}:${pass}@${host}${port}${pathname}?token=${queryVal}&k=1#${hashVal}`;
      const cleaned = publicURL(raw);
      assert.equal(cleaned, `${scheme}://${host}${port}${pathname}`, `iteration ${i}: unexpected publicURL output`);
      assert.equal(cleaned.includes(user), false, `iteration ${i}: username leaked`);
      assert.equal(cleaned.includes(pass), false, `iteration ${i}: password leaked`);
      assert.equal(cleaned.includes(queryVal), false, `iteration ${i}: query leaked`);
      assert.equal(cleaned.includes(hashVal), false, `iteration ${i}: fragment leaked`);
      assert.equal(publicURL(cleaned), cleaned, `iteration ${i}: publicURL must be idempotent`);
    }
    assert.equal(publicURL(':::not-a-url:::'), '[unavailable URL]');
  });

  test('PBT: privateFilter is idempotent, redacts secrets, and preserves protocol identifiers (150 cases)', () => {
    const rng = createRng(0x50524956);
    const identifierKeys = ['id', 'path', 'control', 'status', 'reason', 'role', 'tag', 'type', 'key', 'choice', 'model'];
    for (let i = 0; i < 150; i += 1) {
      const secretA = `sec-${randomAlphaNum(rng, 8, 16)}`;
      const secretB = 10000 + Math.floor(rng() * 900000);
      const inputs = flattenInputs({ token: secretA, pin: secretB });
      const filter = privateFilter(inputs);
      const idKey = pick(rng, identifierKeys);
      const payload = {
        path: '/token',
        [idKey]: secretA,
        label: secretA,
        body: `value=${secretA} pin=${secretB}`,
        items: [secretA, String(secretB), { nested: `echo ${secretA}` }],
      };

      const once = filter(payload);
      const twice = filter(once);
      assert.deepEqual(twice, once, `iteration ${i}: privateFilter must be idempotent`);
      assert.equal(once.body.includes(secretA), false, `iteration ${i}: string secret leaked in body`);
      assert.equal(once.body.includes(String(secretB)), false, `iteration ${i}: numeric secret leaked in body`);
      assert.equal(once.items[0], '[input:/token]');
      assert.equal(once.items[1], '[input:/pin]');
      assert.equal(once.items[2].nested.includes(secretA), false, `iteration ${i}: nested secret leaked`);
      assert.equal(once[idKey], secretA, `iteration ${i}: identifier key ${idKey} must be preserved`);
      assert.equal(once.label, secretA, `iteration ${i}: label alongside path must be preserved`);
    }
  });

  test('PBT: policyDenies enforces combined allowedDomains and safetyPolicy across 150 randomized requests', () => {
    const rng = createRng(0x504f4c44);
    const policy = {
      allowedDomains: ['app.example.test', '*.staging.example.test'],
      safetyPolicy: {
        allowedOrigins: ['app.example.test', '*.staging.example.test'],
        blockedUrlPatterns: ['*checkout*', '*/admin/*'],
        blockedRequests: [{ method: 'DELETE', urlPattern: '**/records/**' }],
      },
    };
    for (let i = 0; i < 150; i += 1) {
      const slug = randomAlphaNum(rng, 3, 10);
      const sub = randomAlphaNum(rng, 2, 6).toLowerCase();
      const allowedUrl = `https://${sub}.staging.example.test/view/${slug}`;
      assert.equal(policyDenies(policy, { url: allowedUrl, method: 'GET', isNavigation: true }), undefined);

      const disallowedHostUrl = `https://${sub}.evil.example/view/${slug}`;
      assert.ok(policyDenies(policy, { url: disallowedHostUrl, method: 'GET', isNavigation: true }));

      const blockedPathUrl = `https://app.example.test/${i % 2 === 0 ? 'checkout' : 'admin'}/${slug}`;
      assert.ok(policyDenies(policy, { url: blockedPathUrl, method: 'GET', isNavigation: true }));

      const deleteUrl = `https://app.example.test/api/records/${slug}`;
      assert.ok(policyDenies(policy, { url: deleteUrl, method: 'DELETE', isNavigation: false }));
      assert.equal(policyDenies(policy, { url: deleteUrl, method: 'GET', isNavigation: false }), undefined);
    }
  });
});
