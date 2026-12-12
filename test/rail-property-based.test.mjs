import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { formatCompactSnapshot } from '../dist/compact.js';
import { redactSecrets, redactString } from '../dist/redact.js';
import { policyDenies } from '../dist/redirect-guard.js';
import { evaluateSafetyPolicy, globToRegExp, matchesAllowedDomain } from '../dist/safety-policy.js';
import { BrowserError } from '../dist/errors.js';
import { attemptTrajectoryReplay, matchSemanticElement, pageFingerprint } from '../dist/trajectory.js';
import { OpenAIDecisionEngine } from '../dist/openai-decision.js';
import { SystemOneScreenJudge, judgeFromScreen } from '../dist/screen-judge.js';
import { CachedDecisionEngine, MemoryDecisionCache } from '../dist/cache-key.js';
import { verifyReadback } from '../dist/completion.js';
import { flattenInputs, } from '../dist/bindings.js';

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

  test('PBT: redactString removes all secret classes and is strictly idempotent over 200 randomized payloads', () => {
    const rng = createRng(0x52454441);
    const queryKeys = ['api_key', 'apikey', 'access_token', 'auth_token', 'token', 'secret', 'password', 'passwd', 'client_secret', 'session_id', 'sig', 'signature', 'x-api-key'];
    const stripePrefixes = ['sk_live_', 'sk_test_', 'rk_live_', 'rk_test_', 'whsec_'];
    const generators = [
      () => {
        const val = randomAlphaNum(rng, 16, 40);
        return { payload: `${pick(rng, ['Bearer', 'bearer', 'BEARER'])} ${val}`, secret: val };
      },
      () => {
        const val = randomAlphaNum(rng, 12, 32);
        return { payload: `${pick(rng, ['Basic', 'basic', 'BASIC'])} ${val}`, secret: val };
      },
      () => {
        const user = randomAlphaNum(rng, 4, 10);
        const pass = randomAlphaNum(rng, 8, 16);
        return { payload: `https://${user}:${pass}@app.example.test/path`, secret: `${user}:${pass}` };
      },
      () => {
        const key = pick(rng, queryKeys);
        const val = randomAlphaNum(rng, 10, 24);
        return { payload: `https://app.example.test/v1?${key}=${val}&ok=1`, secret: val };
      },
      () => {
        const val = `sk-live-${randomAlphaNum(rng, 20, 36)}`;
        return { payload: val, secret: val };
      },
      () => {
        const val = `${pick(rng, stripePrefixes)}${randomAlphaNum(rng, 16, 28)}`;
        return { payload: val, secret: val };
      },
      () => {
        const val = `AIza${randomAlphaNum(rng, 28, 35)}`;
        return { payload: val, secret: val };
      },
      () => {
        const val = `ghp_${randomAlphaNum(rng, 24, 36)}`;
        return { payload: val, secret: val };
      },
      () => {
        const val = `${pick(rng, ['AKIA', 'ASIA'])}${randomAlphaNum(rng, 16, 16).toUpperCase()}`;
        return { payload: val, secret: val };
      },
      () => {
        const val = `eyJ${randomAlphaNum(rng, 12, 20)}.${randomAlphaNum(rng, 12, 20)}.${randomAlphaNum(rng, 12, 20)}`;
        return { payload: val, secret: val };
      },
      () => {
        const body = randomAlphaNum(rng, 24, 48);
        return { payload: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`, secret: body };
      },
    ];

    for (let i = 0; i < 200; i += 1) {
      const { payload: secretPayload, secret } = pick(rng, generators)();
      const prefix = randomAlphaNum(rng, 0, 12);
      const suffix = randomAlphaNum(rng, 0, 12);
      const payload = `${prefix} ${secretPayload} ${suffix}`;
      const once = redactString(payload);
      const twice = redactString(once);
      assert.equal(once.includes(secret), false, `iteration ${i}: secret survived redaction`);
      assert.equal(twice, once, `iteration ${i}: redactString violated idempotency`);
    }
  });

  test('PBT: redactSecrets masks sensitive keys and nested secrets, preserves benign structure, never mutates input, and is idempotent (200 cases)', () => {
    const rng = createRng(0x53454352);
    const sensitiveKeys = [
      'authorization', 'Authorization', 'proxy-authorization', 'cookie', 'set-cookie',
      'x-api-key', 'api_key', 'apiKey', 'password', 'passwd', 'secret',
      'client_secret', 'clientSecret', 'access_token', 'accessToken',
      'refresh_token', 'refreshToken', 'private_key', 'privateKey',
    ];
    for (let i = 0; i < 200; i += 1) {
      const secret = `sk_live_${randomAlphaNum(rng, 20, 28)}`;
      const keyName = pick(rng, sensitiveKeys);
      const keyVal = `plain-secret-${randomAlphaNum(rng, 8, 16)}`;
      const benign = `label-${randomAlphaNum(rng, 4, 12)}`;
      const count = Math.floor(rng() * 1000);
      const original = {
        meta: { count, active: i % 2 === 0, benign },
        headers: { [keyName]: keyVal, accept: 'application/json' },
        items: [{ raw: `auth=${secret}`, safe: benign }],
      };
      const snapshotBefore = JSON.stringify(original);
      const redacted = redactSecrets(original);
      const redactedTwice = redactSecrets(redacted);

      assert.equal(JSON.stringify(original), snapshotBefore, `iteration ${i}: input was mutated`);
      assert.equal(JSON.stringify(redacted).includes(secret), false, `iteration ${i}: nested secret leaked`);
      assert.equal(JSON.stringify(redacted).includes(keyVal), false, `iteration ${i}: sensitive key value leaked`);
      assert.equal(redacted.headers[keyName], '[REDACTED]', `iteration ${i}: sensitive key ${keyName} not masked`);
      assert.equal(redacted.headers.accept, 'application/json', `iteration ${i}: benign header altered`);
      assert.deepEqual(redacted.meta, original.meta, `iteration ${i}: benign metadata altered`);
      assert.equal(redacted.items[0].safe, benign);
      assert.deepEqual(redactedTwice, redacted, `iteration ${i}: redactSecrets violated idempotency`);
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

  test('PBT: matchSemanticElement never crosses non-empty context boundaries across 150 randomized multi-row trees', () => {
    const rng = createRng(0x43545854);
    const actions = ['Delete', 'Edit', 'Archive', 'Save (3 items)', 'Select'];
    const roles = ['button', 'link', 'checkbox'];
    for (let i = 0; i < 150; i += 1) {
      const actionName = pick(rng, actions);
      const role = pick(rng, roles);
      const tag = role === 'link' ? 'a' : role === 'checkbox' ? 'input' : 'button';
      const targetContext = `Row-${randomAlphaNum(rng, 4, 10)}`;
      const siblingCount = 1 + Math.floor(rng() * 6);
      const siblings = Array.from({ length: siblingCount }, (_, idx) => ({
        id: `sib_${idx}`, frame: 0, role, name: actionName, tag, inputType: role === 'checkbox' ? 'checkbox' : '',
        fieldName: 'row_action', formName: 'rows', context: `Row-other-${idx}-${randomAlphaNum(rng, 3, 6)}`,
        disabled: false, readOnly: false, fillable: false,
      }));
      const baseSnap = {
        id: `s-${i}`, url: 'https://app.example/list', title: 'List', texts: [],
        truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 },
      };
      const spec = { frame: 0, role, name: actionName, tag, fieldName: 'row_action', formName: 'rows', context: targetContext };

      // Target row removed: must NEVER match any sibling row
      assert.equal(matchSemanticElement({ ...baseSnap, elements: siblings }, spec), undefined, `iteration ${i}: crossed context boundary`);

      // Target row present alongside siblings: must match only the target row
      const targetEl = { ...siblings[0], id: 'target_el', context: targetContext };
      const matched = matchSemanticElement({ ...baseSnap, elements: [...siblings, targetEl] }, spec);
      assert.equal(matched?.id, 'target_el', `iteration ${i}: failed to match target row with exact context`);
    }
  });

  test('PBT: matchSemanticElement rejects currency/tier/identifier numeric drift while allowing unique parenthesized counters (150 cases)', () => {
    const rng = createRng(0x4e554d53);
    const makeSnap = elements => ({
      id: 's', url: 'https://app.example/plans', title: 'Plans', elements, texts: [],
      truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 },
    });
    const makeBtn = (id, name, context = '') => ({
      id, frame: 0, role: 'button', name, context, tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false,
    });
    const currencies = ['$', '€', '£', '¥'];
    const currencyCodes = ['USD', 'EUR', 'GBP', 'JPY'];
    for (let i = 0; i < 150; i += 1) {
      const a = 1 + Math.floor(rng() * 500);
      const b = a + 1 + Math.floor(rng() * 500);
      const sym = pick(rng, currencies);
      const code = pick(rng, currencyCodes);
      const pairs = [
        [`Plan ${sym}${a}`, `Plan ${sym}${b}`],
        [`Plan (${sym}${a})`, `Plan (${sym}${b})`],
        [`Plan (${a} ${code})`, `Plan (${b} ${code})`],
        [`Tier ${a}`, `Tier ${b}`],
        [`Order #${a}`, `Order #${b}`],
        [`Plan ${sym}${a} (3 items)`, `Plan ${sym}${b} (7 items)`],
      ];
      for (const [wanted, drifted] of pairs) {
        const res = matchSemanticElement(makeSnap([makeBtn('b0', drifted)]), { frame: 0, role: 'button', name: wanted, tag: 'button' });
        assert.equal(res, undefined, `iteration ${i}: must reject numeric drift "${wanted}" -> "${drifted}"`);
      }

      const unit = pick(rng, ['items', 'unread', 'selected', '']);
      const fmt = n => (unit ? `Save (${n} ${unit})` : `Save (${n})`);
      const ok = matchSemanticElement(makeSnap([makeBtn('c0', fmt(b), 'Cart')]), { frame: 0, role: 'button', name: fmt(a), tag: 'button', context: 'Cart' });
      assert.equal(ok?.id, 'c0', `iteration ${i}: must allow unique parenthesized counter "${fmt(a)}" -> "${fmt(b)}"`);
      const wrongCtx = matchSemanticElement(makeSnap([makeBtn('c0', fmt(b), 'Wishlist')]), { frame: 0, role: 'button', name: fmt(a), tag: 'button', context: 'Cart' });
      assert.equal(wrongCtx, undefined, `iteration ${i}: counter tolerance must still enforce context`);
    }
  });

  test('Rail: attemptTrajectoryReplay recaptures once on pre-effect STALE_TARGET from reusableCapture, never retries after started() or ACTION_FAILED', async () => {
    const makeCapture = id => ({
      data: {
        id, url: 'https://app.example/form', title: 'Form', texts: [],
        elements: [
          { id: `${id}_a`, frame: 0, role: 'textbox', name: 'First', context: '', tag: 'input', inputType: 'text', fieldName: 'a', disabled: false, readOnly: false, fillable: true },
          { id: `${id}_b`, frame: 0, role: 'textbox', name: 'Second', context: '', tag: 'input', inputType: 'text', fieldName: 'b', disabled: false, readOnly: false, fillable: true },
        ],
        truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 },
      },
      async dispose() {},
    });
    const record = {
      version: 1, key: 'k', instruction: 'fill', startRoute: 'https://app.example/form', recordedAt: '2026-01-01T00:00:00Z',
      steps: [
        { route: 'https://app.example/form', kind: 'fill', valueKey: '/a', locator: { frame: 0, role: 'textbox', name: 'First', tag: 'input', inputType: 'text', fieldName: 'a' } },
        { route: 'https://app.example/form', kind: 'fill', valueKey: '/b', locator: { frame: 0, role: 'textbox', name: 'Second', tag: 'input', inputType: 'text', fieldName: 'b' } },
      ],
    };
    const ac = new AbortController();
    const runScenario = async mode => {
      let captures = 0, performs = 0;
      const host = {
        page: () => ({}),
        operation: () => ({ signal: ac.signal, timeoutMs: 5000 }),
        capture: async () => makeCapture(`c${++captures}`),
        assert: async () => undefined,
        perform: async (plan, cap, _vals, started) => {
          performs++;
          if (performs === 2) {
            if (mode === 'stale-before-effect') throw new BrowserError('STALE_TARGET', 'detached');
            if (mode === 'stale-after-started') { started(); throw new BrowserError('STALE_TARGET', 'late'); }
            if (mode === 'action-failed') { started(); throw new BrowserError('ACTION_FAILED', 'boom'); }
          }
          started();
          return { status: 'executed', plan, url: cap.data.url, observedUrl: cap.data.url };
        },
      };
      const res = await attemptTrajectoryReplay(host, record, 'fill', { values: { a: '1', b: '2' }, until: () => true, settleTimeoutMs: 500 });
      return { res, captures, performs };
    };

    const recovered = await runScenario('stale-before-effect');
    assert.equal(recovered.res.status, 'verified');
    assert.equal(recovered.captures, 2, 'must recapture live DOM after pre-effect STALE_TARGET on reusableCapture');
    assert.equal(recovered.performs, 3);

    for (const mode of ['stale-after-started', 'action-failed']) {
      const stopped = await runScenario(mode);
      assert.equal(stopped.res.status, 'failed', `${mode} must never retry`);
      assert.equal(stopped.captures, 1, `${mode} must not recapture`);
      assert.equal(stopped.performs, 2, `${mode} must not retry host.perform`);
    }
  });

});
