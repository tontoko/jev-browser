import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { inspect } from 'node:util';
import { flattenInputs, privateFilter } from '../dist/bindings.js';
import { JevBrowser } from '../dist/browser.js';
import { JevDecisionEngine } from '../dist/decision.js';
import { ChatCompletionsImageUnderstanding } from '../dist/image-understanding.js';
import { publicURL } from '../dist/observation.js';
import { OpenAIDecisionEngine } from '../dist/openai-decision.js';
import { redactSecrets, redactString } from '../dist/redact.js';
import { policyDenies } from '../dist/redirect-guard.js';
import {
  checkStorageStateFreshness,
  evaluateSafetyPolicy,
  loadSafetyPolicyFile,
  matchesAllowedDomain,
} from '../dist/safety-policy.js';
import { SystemOneScreenJudge } from '../dist/screen-judge.js';
import { formatTraceFailure, replayTrace, sanitizeFailure } from '../dist/trace.js';

describe('Security & fail-closed invariant rails', () => {
  test('SafetyPolicy fails closed on disallowed origins, uppercase schemes, userinfo tricks, and dangerous schemes', () => {
    const policy = {
      allowedOrigins: ['app.example.test', '*.staging.example.test'],
      blockedUrlPatterns: ['*checkout*', '*stripe.com*', '*/billing/*'],
      blockedRequests: [
        { method: 'DELETE', urlPattern: '**/account**', reason: 'Destructive account deletion blocked.' },
        { method: 'POST', urlPattern: '*/withdraw*', reason: 'Account withdrawal blocked.' },
      ],
    };

    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://app.example.test/dashboard', isNavigation: true }), undefined);
    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://pr-42.staging.example.test/lessons', isNavigation: true }), undefined);
    assert.equal(evaluateSafetyPolicy(policy, { url: 'about:blank', isNavigation: true }), undefined);

    const mustBlockNavigations = [
      'https://evil.example/login',
      'HTTP://evil.example/login',
      'HTTPS://app.example.test@evil.example/',
      'https://app.example.test.evil.example/',
      'https://app.example.test/checkout/session',
      'https://app.example.test/%63heckout/session',
      'https://app.example.test/%2563heckout/session',
      'https://checkout.stripe.com/c/pay/cs_live_123',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://app.example.test/secret',
      'not-a-valid-url',
    ];
    for (const url of mustBlockNavigations) {
      const reason = evaluateSafetyPolicy(policy, { url, isNavigation: true });
      assert.ok(typeof reason === 'string' && reason.length > 0, `expected navigation to be blocked: ${url}`);
    }

    assert.ok(evaluateSafetyPolicy(policy, { url: 'https://app.example.test/api/account/123', method: 'delete' }));
    assert.ok(evaluateSafetyPolicy(policy, { url: 'https://app.example.test/api/%61ccount/123', method: 'DELETE' }));
    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://app.example.test/api/account/123', method: 'GET' }), undefined);
    assert.ok(evaluateSafetyPolicy(policy, { url: 'https://app.example.test/settings/withdraw', method: 'post' }));
  });

  test('matchesAllowedDomain rejects malformed URLs, prefix spoofing, and userinfo spoofing', () => {
    assert.equal(matchesAllowedDomain('https://example.test/home', ['example.test']), true);
    assert.equal(matchesAllowedDomain('https://sub.example.test/home', ['*.example.test']), true);
    assert.equal(matchesAllowedDomain('https://evilexample.test/home', ['*.example.test']), false);
    assert.equal(matchesAllowedDomain('https://example.test.evil.com/', ['example.test']), false);
    assert.equal(matchesAllowedDomain('https://example.test@evil.com/', ['example.test']), false);
    assert.equal(matchesAllowedDomain('not-a-url', ['example.test']), false);
  });

  test('redactString & redactSecrets mask all supported token classes and handle circular objects safely', () => {
    const secrets = [
      'Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig789012345',
      'sk-proj-abc123DEF456ghi789JKL012',
      'ghp_1234567890abcdefghij1234567890',
      'github_pat_11ABCDEFG0123456789_xyz987654321',
      'AKIAIOSFODNN7EXAMPLE',
      'xoxb-123456789012-123456789012-abcdefghij',
    ];

    for (const secret of secrets) {
      const out = redactString(`header: ${secret} trailing`);
      assert.equal(out.includes(secret), false, `secret leaked in redactString: ${secret}`);
      assert.equal(redactString(out), out, 'redactString must be idempotent');
    }

    const circular = { token: secrets[1], nested: { ok: 'plain-text', list: [secrets[2]] } };
    circular.self = circular;
    const redacted = redactSecrets(circular);
    assert.equal(redacted.token.includes(secrets[1]), false);
    assert.equal(redacted.nested.ok, 'plain-text');
    assert.equal(redacted.nested.list[0].includes(secrets[2]), false);
    assert.equal(redacted.self, '[Circular]');

    const sharedEvidence = { text: 'Pro annual', token: secrets[0] };
    const dag = { results: [{ evidence: sharedEvidence }, { evidence: sharedEvidence }] };
    const redactedDag = redactSecrets(dag);
    assert.equal(redactedDag.results[0].evidence.text, 'Pro annual');
    assert.equal(redactedDag.results[1].evidence.text, 'Pro annual');
    assert.equal(redactedDag.results[1].evidence.token.includes(secrets[0]), false);
  });

  test('storageState freshness and policy loader fail closed on missing, expired, or invalid files', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jev-rail-'));
    try {
      const missing = checkStorageStateFreshness(path.join(dir, 'nope.json'), 60_000);
      assert.equal(missing.exists, false);
      assert.equal(missing.fresh, false);

      const stateFile = path.join(dir, 'state.json');
      writeFileSync(stateFile, JSON.stringify({ cookies: [], origins: [] }));
      const fresh = checkStorageStateFreshness(stateFile, 60_000);
      assert.equal(fresh.exists, true);
      assert.equal(fresh.fresh, true);

      const oldTime = new Date(Date.now() - 120_000);
      utimesSync(stateFile, oldTime, oldTime);
      const expired = checkStorageStateFreshness(stateFile, 60_000);
      assert.equal(expired.exists, true);
      assert.equal(expired.fresh, false);

      const badPolicy = path.join(dir, 'bad-policy.json');
      writeFileSync(badPolicy, JSON.stringify({ unknownKey: true }));
      assert.throws(() => loadSafetyPolicyFile(badPolicy), /Invalid safety policy/);

      const strictPolicy = path.join(dir, 'strict-policy.json');
      writeFileSync(strictPolicy, JSON.stringify({ allowedOrigins: ['https://app.example:8443'], enforceSubresourceOrigins: true }));
      assert.equal(loadSafetyPolicyFile(strictPolicy).enforceSubresourceOrigins, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('policyDenies and evaluateSafetyPolicy fail closed on uppercase schemes, leading spaces, non-HTTP schemes, and malformed URLs', () => {
    const redirectPolicy = { allowedDomains: ['https://app.example:8443'] };
    const strictRedirectPolicy = { allowedDomains: ['https://app.example:8443'], safetyPolicy: { enforceSubresourceOrigins: true } };
    const safetyPolicy = { allowedOrigins: ['https://app.example:8443'] };
    const navBypasses = [
      'HTTP://evil.example/steal',
      ' https://evil.example/steal',
      '  http://app.example:8443/downgrade',
      'https://app.example:9999/other-port',
    ];
    const invalidOrNonHttp = [
      'file:///etc/passwd',
      'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)',
      'ftp://app.example/archive.zip',
      'not-a-valid-url',
      '',
    ];
    for (const url of [...navBypasses, ...invalidOrNonHttp]) {
      assert.ok(policyDenies(redirectPolicy, { url, method: 'GET', isNavigation: true }), `policyDenies must block nav: ${url}`);
      assert.ok(policyDenies(strictRedirectPolicy, { url, method: 'GET', isNavigation: false }), `strict policyDenies must block subresource: ${url}`);
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, isNavigation: true }), `evaluateSafetyPolicy must block nav: ${url}`);
    }
    for (const url of invalidOrNonHttp) {
      assert.ok(policyDenies(redirectPolicy, { url, method: 'GET', isNavigation: false }), `policyDenies must block non-HTTP/malformed subresource: ${url}`);
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, isNavigation: false }), `evaluateSafetyPolicy must block non-HTTP/malformed subresource: ${url}`);
    }
    assert.equal(policyDenies(redirectPolicy, { url: 'https://app.example:8443/ok', method: 'GET', isNavigation: true }), undefined);
    assert.equal(policyDenies(redirectPolicy, { url: 'about:blank', method: 'GET', isNavigation: true }), undefined);
  });

  test('matchesAllowedDomain enforces explicit scheme, port, wildcard, and IPv6 bracket rules', () => {
    assert.equal(matchesAllowedDomain('https://app.example:8443/path', ['https://app.example:8443']), true);
    assert.equal(matchesAllowedDomain('http://app.example:8443/path', ['https://app.example:8443']), false);
    assert.equal(matchesAllowedDomain('https://app.example:9999/path', ['https://app.example:8443']), false);
    assert.equal(matchesAllowedDomain('https://app.example/path', ['https://app.example']), true);
    assert.equal(matchesAllowedDomain('https://app.example:443/path', ['https://app.example']), true);
    assert.equal(matchesAllowedDomain('https://app.example:8443/path', ['https://app.example']), false);
    assert.equal(matchesAllowedDomain('http://app.example/path', ['https://app.example']), false);

    assert.equal(matchesAllowedDomain('http://app.example:8443/path', ['app.example']), true);
    assert.equal(matchesAllowedDomain('https://sub.app.example:8443/path', ['*.app.example']), true);
    assert.equal(matchesAllowedDomain('http://[::1]/path', ['[::1]']), true);
    assert.equal(matchesAllowedDomain('http://[::1]:3000/path', ['[::1]']), true);
    assert.equal(matchesAllowedDomain('http://[::1]:3000/path', ['[::1]:3000']), true);
    assert.equal(matchesAllowedDomain('http://[0:0:0:0:0:0:0:1]:3000/path', ['[::1]:3000']), true);
    assert.equal(matchesAllowedDomain('http://[::1]:4000/path', ['[::1]:3000']), false);
    assert.equal(matchesAllowedDomain('https://[::1]:3000/path', ['http://[::1]:3000']), false);
  });

  test('evaluateSafetyPolicy canonicalizes paths and fails closed on multi-encoded and over-encoded payloads', () => {
    const policy = {
      blockedUrlPatterns: ['**/account/delete**', '*checkout*'],
      blockedRequests: [{ method: 'POST', urlPattern: '**/account/delete**' }],
    };
    const evasive = [
      'https://app.example/account//delete',
      'https://app.example/account/./delete',
      'https://app.example/a/../account/delete',
      'https://app.example/account\\delete',
      'https://app.example/account/%2f..%2faccount/delete',
      'https://app.example/%252563heckout/session',
      'https://app.example/%252525252525252563heckout/session',
    ];
    for (const url of evasive) {
      assert.ok(evaluateSafetyPolicy(policy, { url, method: 'GET', isNavigation: true }), `expected block for ${url}`);
    }
    assert.ok(evaluateSafetyPolicy(policy, { url: 'https://app.example/a/../account//delete', method: 'POST' }));
    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://app.example/account/profile', method: 'GET' }), undefined);
  });

  test('subresource SSRF protection blocks private/local/metadata hosts unless allowlisted, while public CDNs load unless enforceSubresourceOrigins is true', () => {
    const policy = { allowedOrigins: ['https://app.example'] };
    const strictPolicy = { allowedOrigins: ['https://app.example'], enforceSubresourceOrigins: true };
    const redirectPolicy = { allowedDomains: ['https://app.example'] };

    const ssrfTargets = [
      'http://127.0.0.1:8080/admin',
      'http://[::1]:8080/admin',
      'http://[::ffff:127.0.0.1]:8080/admin',
      'http://10.0.0.1/internal',
      'http://172.16.0.1/internal',
      'http://192.168.1.1/internal',
      'http://169.254.169.254/latest/meta-data/',
      'http://[fe80::1]/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
    ];
    for (const url of ssrfTargets) {
      assert.ok(evaluateSafetyPolicy(policy, { url, isNavigation: false }), `safetyPolicy must block subresource SSRF: ${url}`);
      assert.ok(policyDenies(redirectPolicy, { url, method: 'GET', isNavigation: false }), `policyDenies must block subresource SSRF: ${url}`);
    }

    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://cdn.example.net/app.css', isNavigation: false }), undefined);
    assert.equal(policyDenies(redirectPolicy, { url: 'https://cdn.example.net/app.css', method: 'GET', isNavigation: false }), undefined);
    assert.ok(evaluateSafetyPolicy(strictPolicy, { url: 'https://cdn.example.net/app.css', isNavigation: false }));
    assert.equal(evaluateSafetyPolicy({ allowedOrigins: ['127.0.0.1'] }, { url: 'http://127.0.0.1:3000/api', isNavigation: false }), undefined);
  });

  test('all model and judge clients reject URL credentials, queries, and fragments and enforce redirect: error', async () => {
    const badBaseUrls = [
      'https://user:pass@model.example/v1',
      'https://token@model.example/v1',
      'https://model.example/v1?api_key=leak',
      'https://model.example/v1#frag',
    ];
    for (const baseURL of badBaseUrls) {
      assert.throws(() => new JevDecisionEngine({ baseURL, apiKey: 'k' }), { code: 'CONFIG' }, `JevDecisionEngine: ${baseURL}`);
      assert.throws(() => new OpenAIDecisionEngine({ baseURL, apiKey: 'k', model: 'm' }), { code: 'CONFIG' }, `OpenAIDecisionEngine: ${baseURL}`);
      assert.throws(() => new SystemOneScreenJudge({ baseURL, apiKey: 'k', model: 'm' }), { code: 'CONFIG' }, `SystemOneScreenJudge: ${baseURL}`);
      assert.throws(() => new ChatCompletionsImageUnderstanding({ baseURL, apiKey: 'k', model: 'm' }), { code: 'CONFIG' }, `ChatCompletionsImageUnderstanding: ${baseURL}`);
    }

    const seenRedirects = [];
    const req = { state: { s: 1 }, questions: { q: { type: 'choice', instructions: 'pick', criteria: { a: 'A' } } } };

    const jev = new JevDecisionEngine({
      baseURL: 'http://127.0.0.1:8765',
      fetch: async (_u, init) => {
        seenRedirects.push(['jev', init?.redirect]);
        return Response.json({ model: 'm', answers: { q: { choice: 'a', confidence: 0.9 } }, usage: { input_tokens: 1, output_tokens: 1 } });
      },
    });
    await jev.decide(req);

    const workers = new JevDecisionEngine({
      baseURL: 'https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/cloudflare/clef-flash',
      apiKey: 'cf',
      fetch: async (_u, init) => {
        seenRedirects.push(['workers', init?.redirect]);
        return Response.json({ success: true, result: { model: 'clef-flash', answers: { q: { choice: 'a', confidence: 0.9 } }, usage: { input_tokens: 1, output_tokens: 1 } } });
      },
    });
    await workers.decide(req);

    const openai = new OpenAIDecisionEngine({
      baseURL: 'http://127.0.0.1:8765/v1',
      model: 'm',
      fetch: async (_u, init) => {
        seenRedirects.push(['openai', init?.redirect]);
        return Response.json({ model: 'm', choices: [{ message: { content: '{"answers":{"q":{"choice":"a","confidence":0.9}}}' } }] });
      },
    });
    await openai.decide(req);

    const judge = new SystemOneScreenJudge({
      baseURL: 'http://127.0.0.1:8765',
      model: 'm',
      fetch: async (_u, init) => {
        seenRedirects.push(['judge', init?.redirect]);
        return Response.json({ answers: { ok: { noul: 0.9 } } });
      },
    });
    await judge.judge({ images: [{ data: 'AA==', mimeType: 'image/png' }], state: {}, items: { ok: 'Ok?' } });

    const img = new ChatCompletionsImageUnderstanding({
      baseURL: 'http://127.0.0.1:8765/v1',
      model: 'm',
      fetch: async (_u, init) => {
        seenRedirects.push(['image', init?.redirect]);
        return Response.json({ choices: [{ message: { content: 'A white pixel.' } }] });
      },
    });
    await img.describe({
      observationId: 'obs-1',
      viewport: { width: 1, height: 1 },
      frames: [{ data: 'AA==', mimeType: 'image/png', capturedAt: '2026-01-01T00:00:00.000Z' }],
    });

    assert.deepEqual(seenRedirects, [
      ['jev', 'error'],
      ['workers', 'error'],
      ['openai', 'error'],
      ['judge', 'error'],
      ['image', 'error'],
    ]);
  });

  test('trace failure diagnostics redact all secret token classes and strip URL credentials/queries/fragments', async () => {
    const secrets = [
      'Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig789012345',
      'sk-proj-abc123DEF456ghi789JKL012',
      'ghp_1234567890abcdefghij1234567890',
      'github_pat_11ABCDEFG0123456789_xyz987654321',
      'AKIAIOSFODNN7EXAMPLE',
      'xoxb-123456789012-123456789012-abcdefghij',
    ];

    const rawFailure = {
      phase: 'oracle',
      stepIndex: 1,
      action: 'submit',
      kind: 'action',
      actor: 'alice',
      param: { auth: secrets[0], apiKey: secrets[1] },
      message: `Mismatch with ${secrets[2]} and ${secrets[3]}`,
      expectedState: { aws: secrets[4], ok: true },
      observedState: { slack: secrets[5], ok: false },
      diffs: [{ path: 'aws', expected: secrets[4], observed: secrets[5], reason: 'mismatch' }],
      completedSteps: [
        {
          index: 0,
          action: 'login',
          kind: 'action',
          actor: 'alice',
          param: { token: secrets[1] },
          url: `https://user:pass@example.test/app?token=${secrets[1]}#sec`,
          durationMs: 5,
        },
      ],
      url: `https://admin:secret@example.test/checkout?key=${secrets[0]}#hash`,
      urls: { alice: `https://alice:pw@example.test/a?q=${secrets[2]}#top` },
    };

    const sanitized = sanitizeFailure(rawFailure);
    const formatted = formatTraceFailure(rawFailure);
    const serialized = JSON.stringify(sanitized);

    for (const secret of secrets) {
      assert.equal(serialized.includes(secret), false, `secret leaked in sanitizeFailure: ${secret}`);
      assert.equal(formatted.includes(secret), false, `secret leaked in formatTraceFailure: ${secret}`);
    }
    assert.equal(sanitized.url, 'https://example.test/checkout');
    assert.equal(sanitized.urls.alice, 'https://example.test/a');
    assert.equal(sanitized.completedSteps[0].url, 'https://example.test/app');
    assert.equal(formatted.includes('admin:secret'), false);
    assert.equal(formatted.includes('#hash'), false);

    // Also verify live replayTrace oracle failure redaction path
    const result = await replayTrace(
      {
        init: { ok: true },
        steps: [
          {
            action: 'trigger',
            kind: 'environment',
            param: { key: secrets[1] },
            state: { token: secrets[4] },
          },
        ],
      },
      {
        actions: {},
        environment: { trigger: () => {} },
        observe: ({ phase }) => (phase === 'init' ? { ok: true } : { token: secrets[5] }),
      },
    );
    assert.equal(result.ok, false);
    for (const secret of secrets) {
      assert.equal(JSON.stringify(result).includes(secret), false, `secret leaked in replayTrace result: ${secret}`);
      assert.equal(result.formattedFailure.includes(secret), false, `secret leaked in replayTrace formattedFailure: ${secret}`);
    }
  });

  test('publicURL strips credentials, query strings, and fragments and fails closed on malformed URLs', () => {
    assert.equal(
      publicURL('https://alice:top-secret@app.example.test:8443/account/settings?token=abc&next=/home#section-2'),
      'https://app.example.test:8443/account/settings',
    );
    assert.equal(publicURL('https://token-only@app.example.test/callback?code=123#frag'), 'https://app.example.test/callback');
    assert.equal(publicURL('http://127.0.0.1:3000/dashboard?debug=1'), 'http://127.0.0.1:3000/dashboard');
    assert.equal(publicURL('about:blank'), 'about:blank');
    assert.equal(publicURL('not-a-valid-url'), '[unavailable URL]');
    assert.equal(publicURL(''), '[unavailable URL]');
  });

  test('privateFilter redacts secret inputs across strings, numbers, and arrays while preserving protocol identifiers', () => {
    const inputs = flattenInputs({
      password: 'CorrectHorseBatteryStaple!',
      pin: 847291,
      tags: ['alpha-secret-tag', 'beta-secret-tag'],
      short: 'ab',
    });
    const filter = privateFilter(inputs);

    const payload = {
      id: 'CorrectHorseBatteryStaple!',
      path: '/password',
      label: 'CorrectHorseBatteryStaple!',
      control: 'CorrectHorseBatteryStaple!',
      status: 'CorrectHorseBatteryStaple!',
      reason: 'CorrectHorseBatteryStaple!',
      choice: 'CorrectHorseBatteryStaple!',
      model: 'CorrectHorseBatteryStaple!',
      text: 'Entered CorrectHorseBatteryStaple! with PIN 847291 and alpha-secret-tag',
      exactShort: 'ab',
      nested: [{ detail: 'beta-secret-tag', keepToken: '[input:/password]', keepPath: '/password' }],
    };

    const filtered = filter(payload);
    assert.equal(filtered.text, 'Entered [input:/password] with PIN [input:/pin] and [input:/tags]');
    assert.equal(filtered.exactShort, '[input:/short]');
    assert.equal(filtered.nested[0].detail, '[input:/tags]');
    assert.equal(filtered.nested[0].keepToken, '[input:/password]');
    assert.equal(filtered.nested[0].keepPath, '/password');

    // Protocol identifiers and input metadata labels must remain untouched
    assert.equal(filtered.id, 'CorrectHorseBatteryStaple!');
    assert.equal(filtered.path, '/password');
    assert.equal(filtered.label, 'CorrectHorseBatteryStaple!');
    assert.equal(filtered.control, 'CorrectHorseBatteryStaple!');
    assert.equal(filtered.status, 'CorrectHorseBatteryStaple!');
    assert.equal(filtered.reason, 'CorrectHorseBatteryStaple!');
    assert.equal(filtered.choice, 'CorrectHorseBatteryStaple!');
    assert.equal(filtered.model, 'CorrectHorseBatteryStaple!');

    // Strictly idempotent
    assert.deepEqual(filter(filtered), filtered);
  });

  test('runtime #private field encapsulation never exposes API keys via JSON, reflection, or util.inspect', () => {
    const secret = 'sk-rail-private-encapsulation-sentinel-9876543210';
    const mockPage = {
      context: () => ({ pages: () => [], on: () => {}, off: () => {} }),
      on: () => {},
      off: () => {},
    };
    const instances = [
      [
        'JevBrowser',
        new JevBrowser({
          page: mockPage,
          apiKey: secret,
          vision: { baseURL: 'https://vision.example.test/v1', model: 'vision-1', apiKey: secret },
          judge: { baseURL: 'https://judge.example.test', model: 'judge-1', apiKey: secret },
        }),
      ],
      ['JevDecisionEngine', new JevDecisionEngine({ baseURL: 'https://jev.example.test', apiKey: secret })],
      ['OpenAIDecisionEngine', new OpenAIDecisionEngine({ baseURL: 'https://openai.example.test/v1', model: 'm', apiKey: secret })],
      [
        'ChatCompletionsImageUnderstanding',
        new ChatCompletionsImageUnderstanding({ baseURL: 'https://vision.example.test/v1', model: 'v', apiKey: secret }),
      ],
      ['SystemOneScreenJudge', new SystemOneScreenJudge({ baseURL: 'https://judge.example.test', model: 'j', apiKey: secret })],
    ];

    for (const [name, instance] of instances) {
      const json = JSON.stringify(instance);
      assert.equal(json.includes(secret), false, `${name}: JSON.stringify leaked secret`);

      const keys = Object.keys(instance);
      assert.equal(keys.includes('apiKey'), false, `${name}: Object.keys exposed apiKey`);
      assert.equal(keys.some(k => k.includes(secret)), false, `${name}: Object.keys leaked secret`);

      const propNames = Object.getOwnPropertyNames(instance);
      assert.equal(propNames.includes('apiKey'), false, `${name}: Object.getOwnPropertyNames exposed apiKey`);
      assert.equal(propNames.some(k => k.includes(secret)), false, `${name}: Object.getOwnPropertyNames leaked secret`);

      const ownKeys = Reflect.ownKeys(instance);
      assert.equal(ownKeys.includes('apiKey'), false, `${name}: Reflect.ownKeys exposed apiKey`);
      for (const key of ownKeys) {
        assert.equal(String(key).includes(secret), false, `${name}: Reflect.ownKeys key leaked secret`);
        const val = instance[key];
        assert.equal(inspect(val, { depth: null, showHidden: true }).includes(secret), false, `${name}: Reflect.ownKeys value for ${String(key)} leaked secret`);
      }

      const inspected = inspect(instance, { depth: null, showHidden: true, showProxy: true });
      assert.equal(inspected.includes(secret), false, `${name}: util.inspect leaked secret`);
    }
  });
});
