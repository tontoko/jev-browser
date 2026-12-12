import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { formatCompactDiff, formatCompactSnapshot } from '../dist/compact.js';
import { diffSnapshots } from '../dist/snapshot-diff.js';
import { redactSecrets, redactString } from '../dist/redact.js';
import { policyDenies } from '../dist/redirect-guard.js';
import { evaluateSafetyPolicy, globToRegExp, matchesAllowedDomain } from '../dist/safety-policy.js';
import { pageFingerprint } from '../dist/trajectory.js';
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

  test('PBT: formatCompactDiff never renders empty [] brackets on changedElements and reports readOnly transitions (150 cases)', () => {
    const rng = createRng(0x52454144 ^ 0x44494646);
    const makeSnap = (id, elements) => ({
      id,
      url: 'https://app.example.test/form',
      title: 'Form',
      truncated: false,
      truncatedElements: false,
      truncatedTexts: false,
      scroll: { y: 0, maxY: 0, height: 600 },
      elements,
      texts: [],
    });
    for (let i = 0; i < 150; i += 1) {
      const roBefore = i % 2 === 0;
      const roAfter = !roBefore;
      const beforeEl = {
        id: `r000000000001_e0_0`,
        frame: 0,
        role: 'textbox',
        name: `Account ID ${i}`,
        context: '',
        tag: 'input',
        inputType: 'text',
        disabled: rng() < 0.3,
        readOnly: roBefore,
        fillable: true,
        filled: rng() < 0.3,
        checked: rng() < 0.2 ? true : undefined,
        expanded: rng() < 0.2 ? false : undefined,
      };
      // Half the iterations toggle ONLY readOnly; the other half toggle readOnly plus random other flags
      const afterEl = {
        ...beforeEl,
        id: `r000000000002_e0_0`,
        readOnly: roAfter,
        ...(i % 3 === 0 ? { disabled: !beforeEl.disabled } : {}),
        ...(i % 5 === 0 ? { filled: !beforeEl.filled } : {}),
      };
      const diff = diffSnapshots(makeSnap('s1', [beforeEl]), makeSnap('s2', [afterEl]));
      assert.equal(diff.changedElements.length, 1);
      const out = formatCompactDiff(diff);
      const changeLines = out.compact.split('\n').filter(line => line.startsWith('~ '));
      assert.equal(changeLines.length, 1, `iteration ${i}: expected 1 change line`);
      assert.equal(changeLines[0].endsWith(' []'), false, `iteration ${i}: must never emit empty [] brackets`);
      assert.ok(
        changeLines[0].includes(`readonly=${roAfter}`),
        `iteration ${i}: expected readonly=${roAfter} in "${changeLines[0]}"`,
      );
    }
  });

  test('PBT: formatCompactDiff filters href/attribute URLs before slicing and formatCompactSnapshot deduplicates controls and matching name= flags (150 cases)', () => {
    const rng = createRng(0x48524546);
    for (let i = 0; i < 150; i += 1) {
      const slug = randomAlphaNum(rng, 4, 10);
      const removedHref = `https://app.example.test/old/${slug}`;
      const addedHref = `https://app.example.test/new/${slug}`;
      const removedVisible = `Removed status ${slug}`;
      const addedVisible = `Added status ${slug}`;
      const fillerHrefs = Array.from({ length: 35 }, (_, idx) => ({
        id: `h${idx}`,
        frame: 0,
        role: 'link',
        text: `https://app.example.test/filler/${slug}/${idx}`,
        context: '',
        attribute: 'href',
      }));
      const prevSnap = {
        id: `p-${i}`,
        url: 'https://app.example.test/table',
        title: 'Table',
        truncated: false,
        truncatedElements: false,
        truncatedTexts: false,
        scroll: { y: 0, maxY: 0, height: 600 },
        elements: [],
        texts: [
          ...fillerHrefs.slice(0, 25),
          { id: 'hr', frame: 0, role: 'link', text: removedHref, context: '', attribute: 'href' },
          { id: 'vr', frame: 0, role: 'paragraph', text: removedVisible, context: '' },
        ],
      };
      const currSnap = {
        ...prevSnap,
        id: `c-${i}`,
        elements: [
          {
            id: `r00000000000a_e0_0`,
            frame: 0,
            role: 'textbox',
            name: 'First Name',
            fieldName: pick(rng, ['first_name', 'first-name', 'First Name', 'firstName']),
            context: '',
            tag: 'input',
            inputType: 'text',
            disabled: false,
            readOnly: false,
            fillable: true,
          },
          {
            id: `r00000000000a_e0_1`,
            frame: 0,
            role: 'textbox',
            name: 'Contact Email',
            fieldName: 'user_email',
            context: '',
            tag: 'input',
            inputType: 'email',
            disabled: false,
            readOnly: false,
            fillable: true,
          },
          {
            id: `r00000000000a_e0_2`,
            frame: 0,
            role: 'button',
            name: `Save ${slug}`,
            context: '',
            tag: 'button',
            inputType: '',
            disabled: false,
            readOnly: false,
            fillable: false,
          },
        ],
        texts: [
          ...fillerHrefs,
          { id: 'ha', frame: 0, role: 'link', text: addedHref, context: '', attribute: 'href' },
          { id: 'dup', frame: 0, role: 'button', text: `  save   ${slug}  `, context: '' },
          { id: 'va', frame: 0, role: 'paragraph', text: addedVisible, context: '' },
        ],
      };

      const initialDiff = formatCompactDiff(diffSnapshots(undefined, currSnap));
      assert.equal(initialDiff.compact.includes(addedHref), false, `iteration ${i}: initial diff leaked href`);
      assert.equal(initialDiff.compact.includes('/filler/'), false, `iteration ${i}: initial diff leaked filler href`);
      assert.ok(initialDiff.compact.includes(`+text: ${addedVisible}`), `iteration ${i}: initial diff dropped visible text behind hrefs`);

      const incDiff = formatCompactDiff(diffSnapshots(prevSnap, currSnap));
      assert.equal(incDiff.compact.includes(addedHref), false, `iteration ${i}: incremental diff leaked added href`);
      assert.equal(incDiff.compact.includes(removedHref), false, `iteration ${i}: incremental diff leaked removed href`);
      assert.ok(incDiff.compact.includes(`+text: ${addedVisible}`), `iteration ${i}: incremental diff missing added visible text`);
      assert.ok(incDiff.compact.includes(`-text: ${removedVisible}`), `iteration ${i}: incremental diff missing removed visible text`);

      const snapOut = formatCompactSnapshot(currSnap);
      assert.equal(snapOut.compact.includes('name=first'), false, `iteration ${i}: redundant matching name= flag emitted`);
      assert.ok(snapOut.compact.includes('name=user_email'), `iteration ${i}: non-matching name= flag must be preserved`);
      const textSection = snapOut.compact.split('## Text\n')[1] ?? '';
      assert.equal(textSection.toLowerCase().includes(`save ${slug.toLowerCase()}`), false, `iteration ${i}: duplicate control label leaked into ## Text`);
      assert.ok(textSection.includes(addedVisible), `iteration ${i}: non-duplicate visible text missing from ## Text`);
    }
  });

});
