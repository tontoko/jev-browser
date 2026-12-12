import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { inspect } from 'node:util';
import { redactSecrets } from '../dist/redact.js';
import {
  ActorSessionPool,
  parseTrace,
  replayTrace,
  sanitizeCompletedSteps,
  sanitizeUrl,
} from '../dist/trace.js';

function makeStubContext() {
  const createdPages = [];
  const ctx = {
    pages: () => createdPages,
    newPage: async () => {
      const page = makeStubPage(ctx);
      createdPages.push(page);
      return page;
    },
    on: () => {},
    off: () => {},
    browser: () => null,
    close: async () => {},
    tracing: { stop: async () => {} },
  };
  return ctx;
}

function makeStubPage(ctx = makeStubContext(), url = 'about:blank') {
  return {
    context: () => ctx,
    url: () => url,
    isClosed: () => false,
    close: async () => {},
    on: () => {},
    off: () => {},
  };
}

function safeJson(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (_key, val) => {
    if (typeof val === 'object' && val !== null) {
      if (seen.has(val)) return '[Circular]';
      seen.add(val);
    }
    return val;
  });
}

describe('Trace replay, ActorSessionPool, redactSecrets, and data: URL security rails', () => {
  test('replayTrace redacts returned completedSteps on both ok:true and ok:false while letting in-flight handlers read prior params', async () => {
    const apiKeySecret = 'sk-proj-traceReplayCanarySecret1234567890';
    const bearerSecret = 'Bearer eyJhbGciOiJIUzI1NiJ9.traceCanaryPayload123.traceCanarySig456';
    const passwordSecret = 'super-secret-password-canary-99';
    const dataBodySecret = 'secret-inline-html-canary-77';
    const seenInFlight = [];

    const stubBrowser = {
      isClosed: false,
      page: makeStubPage(makeStubContext(), `data:text/html,${dataBodySecret}`),
    };

    const passingRes = await replayTrace(
      {
        init: { ready: true },
        steps: [
          {
            action: 'login',
            kind: 'action',
            param: { apiKey: apiKeySecret, password: passwordSecret, authHeader: bearerSecret },
          },
          {
            action: 'inspectPrior',
            kind: 'action',
            param: { note: 'benign' },
          },
        ],
      },
      {
        browser: stubBrowser,
        actions: {
          login: () => {},
          inspectPrior: ({ completedSteps }) => {
            seenInFlight.push(completedSteps[0]?.param?.password);
          },
        },
      },
    );

    assert.equal(passingRes.ok, true);
    assert.deepEqual(seenInFlight, [passwordSecret]);
    const passSerialized = JSON.stringify(passingRes.completedSteps);
    for (const secret of [apiKeySecret, bearerSecret, passwordSecret, dataBodySecret]) {
      assert.equal(passSerialized.includes(secret), false, `passing completedSteps leaked: ${secret}`);
    }
    assert.equal(passingRes.completedSteps[0]?.param?.apiKey, '[REDACTED]');
    assert.equal(passingRes.completedSteps[0]?.param?.password, '[REDACTED]');
    assert.equal(passingRes.completedSteps[0]?.url, 'data:text/html,[REDACTED]');

    const failingRes = await replayTrace(
      {
        init: { ready: true },
        steps: [
          {
            action: 'login',
            kind: 'action',
            param: { apiKey: apiKeySecret, password: passwordSecret, authHeader: bearerSecret },
          },
          {
            action: 'boom',
            kind: 'action',
          },
        ],
      },
      {
        browser: stubBrowser,
        actions: {
          login: () => {},
          boom: () => {
            throw new Error(`failed with ${apiKeySecret}`);
          },
        },
      },
    );

    assert.equal(failingRes.ok, false);
    const failSerialized = JSON.stringify(failingRes);
    for (const secret of [apiKeySecret, bearerSecret, passwordSecret, dataBodySecret]) {
      assert.equal(failSerialized.includes(secret), false, `failing result leaked: ${secret}`);
    }
    assert.equal(failingRes.completedSteps[0]?.param?.apiKey, '[REDACTED]');
    assert.equal(failingRes.completedSteps[0]?.param?.password, '[REDACTED]');
    assert.equal(failingRes.completedSteps[0]?.url, 'data:text/html,[REDACTED]');

    const directSanitized = sanitizeCompletedSteps([
      {
        index: 0,
        action: `step-${apiKeySecret}`,
        kind: 'action',
        actor: `actor-${apiKeySecret}`,
        param: { secret: passwordSecret },
        url: `data:text/html,${dataBodySecret}`,
        durationMs: 1,
      },
    ]);
    assert.equal(JSON.stringify(directSanitized).includes(apiKeySecret), false);
    assert.equal(JSON.stringify(directSanitized).includes(passwordSecret), false);
    assert.equal(JSON.stringify(directSanitized).includes(dataBodySecret), false);
    assert.equal(directSanitized[0]?.url, 'data:text/html,[REDACTED]');
  });

  test('ActorSessionPool encapsulates credentials in #credentials while keeping non-secret options readable', async () => {
    const canaries = {
      baseApiKey: 'CANARY_POOL_BASE_API_KEY_111',
      baseAuthHeader: 'CANARY_POOL_BASE_AUTH_HEADER_222',
      baseUrl: 'https://canary-pool-base.internal.example/v1',
      actorApiKey: 'CANARY_POOL_ACTOR_API_KEY_333',
      actorHeader: 'CANARY_POOL_ACTOR_HEADER_444',
      visionKey: 'CANARY_POOL_VISION_KEY_555',
      judgeKey: 'CANARY_POOL_JUDGE_KEY_666',
      ctxExtraHeader: 'CANARY_POOL_CTX_EXTRA_HEADER_777',
      ctxHttpPassword: 'CANARY_POOL_CTX_HTTP_PASS_888',
      actorCtxPass: 'CANARY_POOL_ACTOR_CTX_PASS_999',
    };
    const allCanaries = Object.values(canaries);

    const assertPoolEncapsulation = (pool, label) => {
      const surfaces = [
        ['JSON.stringify', safeJson(pool) ?? ''],
        ['Object.keys', Object.keys(pool).join('\n')],
        ['Object.getOwnPropertyNames', Object.getOwnPropertyNames(pool).join('\n')],
        ['Reflect.ownKeys', Reflect.ownKeys(pool).map(String).join('\n')],
        ['util.inspect', inspect(pool, { depth: 5, showHidden: true, maxArrayLength: 100, maxStringLength: 20_000 })],
      ];
      for (const [surface, output] of surfaces) {
        for (const canary of allCanaries) {
          assert.equal(output.includes(canary), false, `${label} leaked canary via ${surface}: ${canary}`);
        }
      }
    };

    const capturedContextOptions = [];
    const stubPlaywrightBrowser = {
      newContext: async opts => {
        capturedContextOptions.push(opts);
        return makeStubContext();
      },
    };

    const isolatedPool = new ActorSessionPool({
      mode: 'isolated-context',
      browser: stubPlaywrightBrowser,
      defaultActorId: 'alice',
      browserOptions: {
        model: 'gpt-4o-mini',
        timeoutMs: 12345,
        apiKey: canaries.baseApiKey,
        headers: { Authorization: `Bearer ${canaries.baseAuthHeader}` },
        baseURL: canaries.baseUrl,
        vision: { baseURL: 'https://vision.example/v1', model: 'v1', apiKey: canaries.visionKey },
        judge: { baseURL: 'https://judge.example', model: 'j1', apiKey: canaries.judgeKey },
      },
      actorOptions: {
        bob: {
          model: 'gpt-4.1-mini',
          apiKey: canaries.actorApiKey,
          headers: { 'x-actor-secret': canaries.actorHeader },
        },
      },
      contextOptions: {
        locale: 'en-US',
        extraHTTPHeaders: { 'x-ctx-auth': canaries.ctxExtraHeader },
        httpCredentials: { username: 'u', password: canaries.ctxHttpPassword },
      },
      actorContextOptions: {
        bob: {
          timezoneId: 'UTC',
          httpCredentials: { username: 'bob', password: canaries.actorCtxPass },
        },
      },
    });

    assertPoolEncapsulation(isolatedPool, 'isolated-context ActorSessionPool');
    const inspected = inspect(isolatedPool, { depth: 5 });
    assert.equal(inspected.includes('gpt-4o-mini'), true, 'non-secret browserOptions.model should remain inspectable');
    assert.equal(inspected.includes('12345'), true, 'non-secret browserOptions.timeoutMs should remain inspectable');
    assert.equal(inspected.includes('en-US'), true, 'non-secret contextOptions.locale should remain inspectable');
    assert.equal(inspected.includes('UTC'), true, 'non-secret actorContextOptions.timezoneId should remain inspectable');

    // Verify dynamic allocation still forwards private contextOptions credentials cleanly
    await isolatedPool.acquire('bob');
    assert.equal(capturedContextOptions.length, 1);
    assert.equal(capturedContextOptions[0]?.locale, 'en-US');
    assert.equal(capturedContextOptions[0]?.timezoneId, 'UTC');
    assert.equal(capturedContextOptions[0]?.extraHTTPHeaders?.['x-ctx-auth'], canaries.ctxExtraHeader);
    assert.equal(capturedContextOptions[0]?.httpCredentials?.password, canaries.actorCtxPass);
    assertPoolEncapsulation(isolatedPool, 'isolated-context ActorSessionPool after acquire');

    const singlePool = new ActorSessionPool({
      mode: 'single',
      page: makeStubPage(),
      browserOptions: {
        model: 'single-model',
        apiKey: canaries.baseApiKey,
        headers: { Authorization: `Bearer ${canaries.baseAuthHeader}` },
      },
    });
    assertPoolEncapsulation(singlePool, 'single ActorSessionPool');
    assert.equal(inspect(singlePool, { depth: 5 }).includes('single-model'), true);
    await isolatedPool.close();
    await singlePool.close();
  });

  test('redactSecrets defines own __proto__ properties safely without mutating prototypes', () => {
    const raw = JSON.parse(
      '{"__proto__":{"polluted":true,"apiKey":"sk-proj-protoSecret1234567890abcdef","password":"pw"},"nested":{"__proto__":{"deepPolluted":true,"secret":"topsecret"}},"ok":"keep"}',
    );
    const out = redactSecrets(raw);

    assert.equal(Object.getPrototypeOf(out), Object.prototype);
    assert.equal(Object.getPrototypeOf(out.nested), Object.prototype);
    assert.equal(out.polluted, undefined);
    assert.equal(out.nested.deepPolluted, undefined);
    assert.equal(({}).polluted, undefined);

    const ownProtoDesc = Object.getOwnPropertyDescriptor(out, '__proto__');
    assert.ok(ownProtoDesc);
    assert.equal(ownProtoDesc.value.apiKey, '[REDACTED]');
    assert.equal(ownProtoDesc.value.password, '[REDACTED]');
    assert.equal(JSON.stringify(out).includes('sk-proj-protoSecret1234567890abcdef'), false);
    assert.equal(JSON.stringify(out).includes('topsecret'), false);
    assert.equal(out.ok, 'keep');
    assert.deepEqual(redactSecrets(out), out);
  });

  test('sanitizeUrl masks data: URI payloads while preserving only scheme and optional media type', () => {
    assert.equal(sanitizeUrl('data:text/html,secret-body-here'), 'data:text/html,[REDACTED]');
    assert.equal(sanitizeUrl('data:text/plain;charset=utf-8;base64,c2VjcmV0LWJvZHk='), 'data:text/plain,[REDACTED]');
    assert.equal(sanitizeUrl('data:text/html;token=sk-proj-1234567890abcdef1234,secret'), 'data:text/html,[REDACTED]');
    assert.equal(sanitizeUrl('data:,secret-body-here'), 'data:,[REDACTED]');
    assert.equal(sanitizeUrl('DATA:APPLICATION/JSON,{"token":"secret"}'), 'data:application/json,[REDACTED]');
    assert.equal(sanitizeUrl('data:not-a-valid-mime-secret,body'), 'data:,[REDACTED]');
    assert.equal(sanitizeUrl(sanitizeUrl('data:text/html,secret-body-here')), 'data:text/html,[REDACTED]');
  });

  test('parseTrace remains zero-copy for init, param, state, and fault references', () => {
    const init = { count: 0 };
    const param = { token: 'x' };
    const state = { count: 1 };
    const fault = { kind: 'offline' };
    const trace = parseTrace({
      init,
      steps: [{ action: 'inc', kind: 'action', param, state }],
      fault,
    });
    assert.equal(trace.init, init);
    assert.equal(trace.steps[0]?.param, param);
    assert.equal(trace.steps[0]?.state, state);
    assert.equal(trace.fault, fault);
  });
});
