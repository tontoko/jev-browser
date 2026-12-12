import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { normalizeURLForCache } from '../dist/cache-key.js';
import { JsonFileDecisionCache, JsonFileTrajectoryStore } from '../dist/node-stores.js';
import { redactSecrets, redactString } from '../dist/redact.js';
import { policyDenies } from '../dist/redirect-guard.js';
import { renderRunReportHtml, writeRunReport } from '../dist/report.js';
import {
  checkStorageStateFreshness,
  evaluateSafetyPolicy,
  loadSafetyPolicyFile,
  matchesAllowedDomain,
} from '../dist/safety-policy.js';
import { SqliteDecisionCache, SqliteTrajectoryStore } from '../dist/sqlite-store.js';
import { extractTrajectory } from '../dist/trajectory.js';
import { evaluateOriginPolicy, isPrivateOrMetadataHost } from '../dist/url-policy.js';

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

  test('redactString & redactSecrets mask all supported token classes, sensitive keys, and circular/DAG objects safely', () => {
    const pemKey = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEAnFakePrivateKeyMaterial1234567890',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const secrets = [
      'Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig789012345',
      'bearer lower_case_bearer_token_123456',
      'Basic dXNlcjpwYXNzMTIzNDU2',
      'basic YWRtaW46c2VjcmV0==',
      'sk-proj-abc123DEF456ghi789JKL012',
      'sk_live_51AbCdEfGhIjKlMnOpQrStUv',
      'sk_test_51AbCdEfGhIjKlMnOpQrStUv',
      'rk_live_51AbCdEfGhIjKlMnOpQrStUv',
      'rk_test_51AbCdEfGhIjKlMnOpQrStUv',
      'whsec_AbCdEfGhIjKlMnOpQrStUvWx',
      'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe',
      'ghp_1234567890abcdefghij1234567890',
      'github_pat_11ABCDEFG0123456789_xyz987654321',
      'AKIAIOSFODNN7EXAMPLE',
      'ASIAIOSFODNN7EXAMPLE',
      'xoxb-123456789012-123456789012-abcdefghij',
      pemKey,
    ];

    for (const secret of secrets) {
      const out = redactString(`header: ${secret} trailing`);
      assert.equal(out.includes(secret), false, `secret leaked in redactString: ${secret}`);
      assert.equal(redactString(out), out, 'redactString must be idempotent');
    }

    const urlWithCreds = 'https://alice:superpass123@api.example.test/v1/items?api_key=k1&apikey=k2&access_token=t1&auth_token=t2&token=t3&secret=s1&password=p1&passwd=p2&client_secret=cs1&session_id=sid1&sig=sg1&signature=sg2&x-api-key=xk1&tab=main';
    const redactedUrl = redactString(urlWithCreds);
    for (const leaked of ['alice:superpass123', '=k1', '=k2', '=t1', '=t2', '=t3', '=s1', '=p1', '=p2', '=cs1', '=sid1', '=sg1', '=sg2', '=xk1']) {
      assert.equal(redactedUrl.includes(leaked), false, `URL secret leaked: ${leaked} in ${redactedUrl}`);
    }
    assert.ok(redactedUrl.includes('tab=main'));
    assert.equal(redactString(redactedUrl), redactedUrl, 'URL redaction must be idempotent');

    const sensitiveKeys = [
      'authorization', 'Authorization', 'proxy-authorization', 'cookie', 'set-cookie',
      'x-api-key', 'api_key', 'apiKey', 'password', 'passwd', 'secret',
      'client_secret', 'clientSecret', 'access_token', 'accessToken',
      'refresh_token', 'refreshToken', 'private_key', 'privateKey',
    ];
    const obj = { benign: 'keep-me', 'set-cookie': ['sid=abc123; HttpOnly'] };
    for (const k of sensitiveKeys) {
      if (k !== 'set-cookie') obj[k] = `raw-value-${k}`;
    }
    const redactedObj = redactSecrets(obj);
    assert.equal(redactedObj.benign, 'keep-me');
    assert.deepEqual(redactedObj['set-cookie'], ['[REDACTED]']);
    for (const k of sensitiveKeys) {
      if (k !== 'set-cookie') assert.equal(redactedObj[k], '[REDACTED]', `sensitive key ${k} must be masked`);
    }
    assert.deepEqual(redactSecrets(redactedObj), redactedObj, 'redactSecrets must be idempotent');

    const circular = { token: secrets[4], nested: { ok: 'plain-text', list: [secrets[11]] } };
    circular.self = circular;
    const redacted = redactSecrets(circular);
    assert.equal(redacted.token.includes(secrets[4]), false);
    assert.equal(redacted.nested.ok, 'plain-text');
    assert.equal(redacted.nested.list[0].includes(secrets[11]), false);
    assert.equal(redacted.self, '[Circular]');

    const sharedEvidence = { text: 'Pro annual', token: secrets[0], password: 'plain-password' };
    const dag = { results: [{ evidence: sharedEvidence }, { evidence: sharedEvidence }] };
    const redactedDag = redactSecrets(dag);
    assert.equal(redactedDag.results[0].evidence.text, 'Pro annual');
    assert.equal(redactedDag.results[1].evidence.text, 'Pro annual');
    assert.equal(redactedDag.results[1].evidence.token.includes(secrets[0]), false);
    assert.equal(redactedDag.results[1].evidence.password, '[REDACTED]');
  });

  test('normalizeURLForCache, reports, trajectories, caches, and CLI redact secrets and enforce POSIX 0o600 permissions', async () => {
    const secretKey = 'sk_live_51AbCdEfGhIjKlMnOpQrStUv';
    const bearer = 'bearer lower_secret_token_987654321';
    const googleKey = 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe';
    const awsSts = 'ASIAIOSFODNN7EXAMPLE';

    // 1. normalizeURLForCache strips userinfo & sensitive query parameters
    const normalized = normalizeURLForCache(
      `https://admin:topsecret@app.example.test/dashboard?api_key=${secretKey}&access_token=tok1&client_secret=cs1&password=pw1&secret=s1&auth_token=at1&x-api-key=xk1&tab=billing`,
    );
    assert.equal(normalized, 'https://app.example.test/dashboard?tab=billing');

    // 2. renderRunReportHtml & writeRunReport redact all fields and write with 0o600 on POSIX
    const dir = mkdtempSync(path.join(tmpdir(), 'jev-sec-persist-'));
    try {
      const runResult = {
        status: 'complete',
        reason: 'verified',
        steps: [
          {
            url: `https://user:pass@app.example.test/step?api_key=${secretKey}`,
            plan: {
              id: 'p1',
              snapshotId: 's1',
              confidence: 0.99,
              decision: { model: 'test-model', usage: { input_tokens: 1, output_tokens: 1 }, elapsedMs: 1 },
              action: {
                kind: 'click',
                target: { frame: 0, role: 'button', name: `Pay with ${googleKey}`, tag: 'button', context: `ctx ${awsSts}` },
              },
            },
          },
        ],
        consoleErrors: [`Auth failed: ${bearer}`],
        matchedNetwork: [{ method: 'GET', status: 200, url: `https://u:p@api.example.test/data?token=${secretKey}` }],
        blockedPolicyEvents: [{ method: 'POST', url: `https://u:p@evil.example.test/?secret=${awsSts}`, reason: `Blocked ${bearer}` }],
        audit: [{ status: 'pass', source: 'dom', confidence: 0.95, evidence: { text: `Key ${googleKey}` } }],
        replay: {
          hit: true,
          replayedSteps: 1,
          repairedSteps: 1,
          fallbackSteps: 0,
          key: 'k1',
          verdict: 'healed',
          heals: [{
            stepIndex: 0,
            kind: 'click',
            before: { frame: 0, role: 'button', name: secretKey, tag: 'button' },
            after: { role: 'button', name: googleKey, tag: 'button' },
            confidence: 0.9,
            playwrightPatch: { before: `getByRole("${secretKey}")`, after: `getByRole("${googleKey}")` },
          }],
        },
      };
      const reportMeta = { title: `Report ${secretKey}`, instruction: `Run with ${bearer}` };
      const html = renderRunReportHtml(runResult, reportMeta);
      for (const secret of [secretKey, bearer, googleKey, awsSts, 'user:pass', 'u:p']) {
        assert.equal(html.includes(secret), false, `HTML report leaked secret: ${secret}`);
      }
      const reportPath = path.join(dir, 'report.html');
      writeRunReport(runResult, reportPath, reportMeta);
      const reportOnDisk = readFileSync(reportPath, 'utf8');
      assert.equal(reportOnDisk.includes(secretKey), false);
      if (process.platform !== 'win32') {
        assert.equal(statSync(reportPath).mode & 0o777, 0o600, 'report.html must have 0o600 permissions');
      }

      // 3. extractTrajectory redacts instruction and locator metadata
      const traj = extractTrajectory(
        'traj-key',
        `Login with ${bearer} and ${secretKey}`,
        `https://admin:pw@app.example.test/start?api_key=${secretKey}&tab=1`,
        runResult.steps,
      );
      const trajJson = JSON.stringify(traj);
      for (const secret of [secretKey, bearer, googleKey, awsSts, 'admin:pw', 'user:pass']) {
        assert.equal(trajJson.includes(secret), false, `extractTrajectory leaked secret: ${secret}`);
      }

      // 4. JsonFileTrajectoryStore & JsonFileDecisionCache redact on write & enforce 0o600
      const jsonTrajPath = path.join(dir, 'trajectories.json');
      const jsonTrajStore = new JsonFileTrajectoryStore(jsonTrajPath);
      jsonTrajStore.set('k1', {
        version: 1,
        key: 'k1',
        instruction: `Secret ${secretKey}`,
        startRoute: `https://u:p@app.example.test/?token=${googleKey}`,
        steps: [],
        recordedAt: '2026-01-01T00:00:00.000Z',
      });
      const rawJsonTraj = readFileSync(jsonTrajPath, 'utf8');
      assert.equal(rawJsonTraj.includes(secretKey), false);
      assert.equal(rawJsonTraj.includes(googleKey), false);
      if (process.platform !== 'win32') {
        assert.equal(statSync(jsonTrajPath).mode & 0o777, 0o600, 'trajectories.json must have 0o600 permissions');
      }

      const jsonCachePath = path.join(dir, 'cache.json');
      const jsonCache = new JsonFileDecisionCache(jsonCachePath);
      jsonCache.set('c1', { model: `m-${secretKey}`, answers: { q: { choice: 'a', confidence: 0.9 } } });
      const rawJsonCache = readFileSync(jsonCachePath, 'utf8');
      assert.equal(rawJsonCache.includes(secretKey), false);
      if (process.platform !== 'win32') {
        assert.equal(statSync(jsonCachePath).mode & 0o777, 0o600, 'cache.json must have 0o600 permissions');
      }

      // 5. SqliteTrajectoryStore & SqliteDecisionCache redact on write & enforce 0o600
      const sqliteTrajPath = path.join(dir, 'trajectories.sqlite');
      const sqliteTraj = new SqliteTrajectoryStore(sqliteTrajPath);
      const sqliteCachePath = path.join(dir, 'cache.sqlite');
      const sqliteCache = new SqliteDecisionCache(sqliteCachePath);
      try {
        await sqliteTraj.set('k1', {
          version: 1,
          key: 'k1',
          instruction: `Secret ${secretKey} ${bearer}`,
          startRoute: 'https://app.example.test/',
          steps: [],
          recordedAt: '2026-01-01T00:00:00.000Z',
        });
        const storedTraj = await sqliteTraj.get('k1');
        assert.equal(JSON.stringify(storedTraj).includes(secretKey), false);
        assert.equal(JSON.stringify(storedTraj).includes(bearer), false);

        await sqliteCache.set('c1', { model: `m-${googleKey}`, answers: { q: { choice: 'a', confidence: 0.9 } } });
        const storedCache = await sqliteCache.get('c1');
        assert.equal(JSON.stringify(storedCache).includes(googleKey), false);

        if (process.platform !== 'win32') {
          for (const dbPath of [sqliteTrajPath, sqliteCachePath]) {
            assert.equal(statSync(dbPath).mode & 0o777, 0o600, `${path.basename(dbPath)} must have 0o600 permissions`);
            for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
              if (existsSync(sidecar)) {
                assert.equal(statSync(sidecar).mode & 0o777, 0o600, `${path.basename(sidecar)} must have 0o600 permissions`);
              }
            }
          }
        }
      } finally {
        await sqliteTraj.close();
        await sqliteCache.close();
      }

      // 6. CLI write() error payload & export-playwright stdout redaction
      const rawTrajWithSecret = path.join(dir, 'raw-traj.json');
      writeFileSync(rawTrajWithSecret, JSON.stringify({
        k1: {
          version: 1,
          key: 'k1',
          instruction: `Export ${secretKey}`,
          startRoute: `https://user:pass@app.example.test/?api_key=${googleKey}`,
          steps: [],
          recordedAt: '2026-01-01T00:00:00.000Z',
        },
      }));
      const exported = execFileSync(process.execPath, ['dist/cli.js', 'export-playwright', rawTrajWithSecret], {
        encoding: 'utf8',
        env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
      });
      assert.equal(exported.includes(secretKey), false, 'export-playwright leaked secretKey');
      assert.equal(exported.includes(googleKey), false, 'export-playwright leaked googleKey');
      assert.equal(exported.includes('user:pass'), false, 'export-playwright leaked URL userinfo');

      let cliErrOut = '';
      try {
        execFileSync(process.execPath, ['dist/cli.js', 'call', `unknown_${secretKey}`], {
          encoding: 'utf8',
          env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
        });
      } catch (err) {
        cliErrOut = String(err.stdout ?? '');
      }
      assert.ok(cliErrOut.includes('"ok":false'), 'CLI error must emit JSON error payload');
      assert.equal(cliErrOut.includes(secretKey), false, 'CLI error payload leaked secretKey');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    assert.equal(evaluateSafetyPolicy({ allowedOrigins: ['[::1]'] }, { url: 'http://[::1]:3000/api', isNavigation: false }), undefined);
    assert.equal(evaluateSafetyPolicy({ allowedOrigins: ['[::1]'] }, { url: 'http://[::1]:3000/home', isNavigation: true }), undefined);
  });

  test('128-bit IP classifier blocks SIIT, NAT64, 6to4, Teredo, site-local, discard, RFC 2544, and malformed literals while allowing public IPs', () => {
    const specialHosts = [
      '[::ffff:0:127.0.0.1]',
      '[64:ff9b::127.0.0.1]',
      '[64:ff9b:1::127.0.0.1]',
      '[2002:7f00:1::]',
      '[2001:0:4136:e378:8000:63bf:80ff:fffe]',
      '[fec0::1]',
      '[100::1]',
      '198.18.0.1',
      '198.19.255.254',
    ];
    const safetyPolicy = { allowedOrigins: ['https://app.example'] };
    const redirectPolicy = { allowedDomains: ['https://app.example'] };
    for (const host of specialHosts) {
      const url = `http://${host}/probe`;
      assert.equal(isPrivateOrMetadataHost(host), true, `expected private/special host: ${host}`);
      assert.ok(evaluateOriginPolicy(url, ['https://app.example'], { isNavigation: false, label: 'allowedOrigins' }), `evaluateOriginPolicy must block ${url}`);
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, isNavigation: false }), `evaluateSafetyPolicy must block ${url}`);
      assert.ok(policyDenies(redirectPolicy, { url, method: 'GET', isNavigation: false }), `policyDenies must block ${url}`);
    }
    for (const malformed of ['[::1', '[zzzz::1]', '1:2:3:4:5:6:7:8:9']) {
      assert.equal(isPrivateOrMetadataHost(malformed), true, `malformed IP must fail closed: ${malformed}`);
    }
    for (const publicHost of ['93.184.216.34', '198.17.255.255', '198.20.0.0', '[2606:4700:4700::1111]', '[2001:4860:4860::8888]']) {
      assert.equal(isPrivateOrMetadataHost(publicHost), false, `public IP must be allowed: ${publicHost}`);
      assert.equal(evaluateOriginPolicy(`https://${publicHost}/asset.js`, ['https://app.example'], { isNavigation: false, label: 'allowedOrigins' }), undefined);
    }
  });

  test('authority normalizer blocks default ports, userinfo, and trailing dots across blockedUrlPatterns, blockedRequests, and policyDenies', () => {
    const safetyPolicy = {
      blockedUrlPatterns: ['https://example.com/admin/*', 'http://example.com/internal/*'],
      blockedRequests: [
        { method: 'POST', urlPattern: 'https://example.com/admin/*' },
        { method: 'DELETE', urlPattern: 'http://example.com/internal/*' },
      ],
    };
    const redirectPolicy = { allowedDomains: [], safetyPolicy };
    const httpsMutations = [
      'https://example.com:443/admin/users',
      'https://user@example.com/admin/users',
      'https://user:pass@example.com/admin/users',
      'https://example.com./admin/users',
      'HTTPS://user:pass@EXAMPLE.COM.:443/admin/users',
      'https://user:pass@example.com.:443/%2561dmin/users',
      'https://user@example.com:443/a/../admin//users',
      'https://example.com.:443/a/%2f..%2fadmin/users',
    ];
    for (const url of httpsMutations) {
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, method: 'GET' }), `blockedUrlPatterns must block ${url}`);
      assert.ok(evaluateSafetyPolicy({ blockedRequests: safetyPolicy.blockedRequests }, { url, method: 'POST' }), `blockedRequests must block POST ${url}`);
      assert.ok(policyDenies(redirectPolicy, { url, method: 'GET', isNavigation: false }), `policyDenies must block ${url}`);
    }
    for (const url of ['http://example.com:80/internal/status', 'http://user:pass@example.com.:80/x/../%69nternal/status']) {
      assert.ok(evaluateSafetyPolicy(safetyPolicy, { url, method: 'GET' }), `blockedUrlPatterns must block ${url}`);
      assert.ok(evaluateSafetyPolicy({ blockedRequests: safetyPolicy.blockedRequests }, { url, method: 'DELETE' }), `blockedRequests must block DELETE ${url}`);
      assert.ok(policyDenies(redirectPolicy, { url, method: 'DELETE', isNavigation: false }), `policyDenies must block ${url}`);
    }
    assert.equal(evaluateSafetyPolicy(safetyPolicy, { url: 'https://example.com:443/public/ok', method: 'GET' }), undefined);
    assert.equal(evaluateSafetyPolicy({ blockedRequests: safetyPolicy.blockedRequests }, { url: 'https://example.com:443/admin/users', method: 'GET' }), undefined);
  });

});
