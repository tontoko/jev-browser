import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { redactSecrets, redactString } from '../dist/redact.js';
import {
  checkStorageStateFreshness,
  evaluateSafetyPolicy,
  loadSafetyPolicyFile,
  matchesAllowedDomain,
} from '../dist/safety-policy.js';
import { createFaultScope, validateOracleCheck } from '../dist/trace.js';

describe('Polku-style security & fail-closed invariant rails', () => {
  test('SafetyPolicy fails closed on disallowed origins, uppercase schemes, userinfo tricks, and dangerous schemes', () => {
    const policy = {
      allowedOrigins: ['app.polku.dev', '*.staging.polku.dev'],
      blockedUrlPatterns: ['*checkout*', '*stripe.com*', '*/billing/*'],
      blockedRequests: [
        { method: 'DELETE', urlPattern: '**/account**', reason: 'Destructive account deletion blocked.' },
        { method: 'POST', urlPattern: '*/withdraw*', reason: 'Account withdrawal blocked.' },
      ],
    };

    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://app.polku.dev/dashboard', isNavigation: true }), undefined);
    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://pr-42.staging.polku.dev/lessons', isNavigation: true }), undefined);
    assert.equal(evaluateSafetyPolicy(policy, { url: 'about:blank', isNavigation: true }), undefined);

    const mustBlockNavigations = [
      'https://evil.example/login',
      'HTTP://evil.example/login',
      'HTTPS://app.polku.dev@evil.example/',
      'https://app.polku.dev.evil.example/',
      'https://app.polku.dev/checkout/session',
      'https://app.polku.dev/%63heckout/session',
      'https://app.polku.dev/%2563heckout/session',
      'https://checkout.stripe.com/c/pay/cs_live_123',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://app.polku.dev/secret',
      'not-a-valid-url',
    ];
    for (const url of mustBlockNavigations) {
      const reason = evaluateSafetyPolicy(policy, { url, isNavigation: true });
      assert.ok(typeof reason === 'string' && reason.length > 0, `expected navigation to be blocked: ${url}`);
    }

    assert.ok(evaluateSafetyPolicy(policy, { url: 'https://app.polku.dev/api/account/123', method: 'delete' }));
    assert.ok(evaluateSafetyPolicy(policy, { url: 'https://app.polku.dev/api/%61ccount/123', method: 'DELETE' }));
    assert.equal(evaluateSafetyPolicy(policy, { url: 'https://app.polku.dev/api/account/123', method: 'GET' }), undefined);
    assert.ok(evaluateSafetyPolicy(policy, { url: 'https://app.polku.dev/settings/withdraw', method: 'post' }));
  });

  test('matchesAllowedDomain rejects malformed URLs, prefix spoofing, and userinfo spoofing', () => {
    assert.equal(matchesAllowedDomain('https://polku.dev/home', ['polku.dev']), true);
    assert.equal(matchesAllowedDomain('https://sub.polku.dev/home', ['*.polku.dev']), true);
    assert.equal(matchesAllowedDomain('https://evilpolku.dev/home', ['*.polku.dev']), false);
    assert.equal(matchesAllowedDomain('https://polku.dev.evil.com/', ['polku.dev']), false);
    assert.equal(matchesAllowedDomain('https://polku.dev@evil.com/', ['polku.dev']), false);
    assert.equal(matchesAllowedDomain('not-a-url', ['polku.dev']), false);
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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('trace replay oracles reject non-deterministic configs and FaultScope redacts secrets in cleanup errors', async () => {
    const forbiddenConfigs = [
      { kind: 'confidence', minConfidence: 0.9 },
      { kind: 'semantic', expected: 'ok' },
      { kind: 'llm', prompt: 'looks good?' },
      { kind: 'model-complete' },
      { kind: 'self-reported' },
      { kind: 'until', check: () => true, confidence: 0.8 },
      { kind: 'until', check: () => true, allowModelComplete: true },
      { kind: 'playwright-assert', assert: () => undefined, trustModelCompletion: true },
    ];
    for (const cfg of forbiddenConfigs) {
      assert.throws(() => validateOracleCheck(cfg), /Non-deterministic/);
    }

    const scope = createFaultScope();
    const secret = 'Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig789012345';
    scope.addDisposer(() => {
      throw new Error(`teardown failed with ${secret}`);
    }, `cleanup-${secret}`);
    const cleanup = await scope.dispose();
    assert.equal(cleanup.status, 'partial-error');
    assert.equal(cleanup.errors.length, 1);
    assert.equal(cleanup.errors[0].message.includes(secret), false);
    assert.equal(cleanup.errors[0].label.includes(secret), false);
  });
});
