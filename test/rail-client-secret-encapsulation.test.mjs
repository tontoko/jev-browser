import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { inspect } from 'node:util';
import { JevBrowser } from '../dist/browser.js';
import { stripLaunchOptions } from '../dist/browser/node-launch.js';
import { JevDecisionEngine } from '../dist/decision.js';
import { ChatCompletionsImageUnderstanding } from '../dist/image-understanding.js';
import { NativeBrowser } from '../dist/native.js';
import { OpenAIDecisionEngine } from '../dist/openai-decision.js';
import { SystemOneScreenJudge, } from '../dist/screen-judge.js';
import { formatTraceFailure, replayTrace, sanitizeFailure } from '../dist/trace.js';

describe('Client endpoint, trace redaction, and secret encapsulation rails', () => {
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

  test('runtime canary-secret serialization and inspection rails leak zero secrets across all client classes', async () => {
    const canaries = {
      apiKey: 'CANARY_API_KEY_9f8e7d',
      headerVal: 'CANARY_HEADER_SECRET_1a2b3c',
      baseURL: 'https://canary-endpoint-4d5e6f.internal.example/v1',
      cdpHeaderVal: 'CANARY_CDP_HEADER_7g8h9i',
      cdpEndpoint: 'https://canary-cdp-0j1k2l.internal.example:9222',
      wsEndpoint: 'wss://canary-ws-3m4n5o.internal.example/ws',
      cookieVal: 'CANARY_STORAGE_COOKIE_6p7q8r',
      extraHeaderVal: 'CANARY_EXTRA_HTTP_HEADER_9s0t1u',
      httpPassword: 'CANARY_HTTP_CRED_PASS_2v3w4x',
      visionKey: 'CANARY_VISION_KEY_5y6z7a',
      visionHost: 'https://canary-vision-8b9c0d.internal.example/v1',
      judgeKey: 'CANARY_JUDGE_KEY_1e2f3g',
      judgeHost: 'https://canary-judge-4h5i6j.internal.example',
    };
    const allCanaries = Object.values(canaries);

    const safeJson = value => {
      const seen = new WeakSet();
      return JSON.stringify(value, (_key, val) => {
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        return val;
      });
    };

    const assertZeroCanaryLeak = (target, label) => {
      const surfaces = [
        ['JSON.stringify', safeJson(target) ?? ''],
        ['Object.keys', Object.keys(target).join('\n')],
        ['Object.getOwnPropertyNames', Object.getOwnPropertyNames(target).join('\n')],
        ['Reflect.ownKeys', Reflect.ownKeys(target).map(String).join('\n')],
        ['util.inspect', inspect(target, { depth: 6, showHidden: true, maxArrayLength: 100, maxStringLength: 20_000 })],
      ];
      for (const [surface, output] of surfaces) {
        for (const canary of allCanaries) {
          assert.equal(output.includes(canary), false, `${label} leaked canary via ${surface}: ${canary}`);
        }
      }
    };

    const makeStubPage = () => {
      const ctx = {
        pages: () => [],
        on: () => {},
        off: () => {},
        browser: () => null,
        tracing: { stop: async () => {} },
      };
      return {
        context: () => ctx,
        url: () => 'about:blank',
        isClosed: () => false,
        on: () => {},
        off: () => {},
      };
    };

    const rawLaunchOptions = {
      apiKey: canaries.apiKey,
      headers: { authorization: `Bearer ${canaries.headerVal}`, 'x-api-token': canaries.headerVal },
      baseURL: canaries.baseURL,
      cdpHeaders: { authorization: `Bearer ${canaries.cdpHeaderVal}` },
      cdpEndpoint: canaries.cdpEndpoint,
      wsEndpoint: canaries.wsEndpoint,
      storageState: {
        cookies: [{ name: 'sid', value: canaries.cookieVal, domain: 'example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
        origins: [],
      },
      contextOptions: {
        extraHTTPHeaders: { 'x-extra-auth': canaries.extraHeaderVal },
        httpCredentials: { username: 'canary-user', password: canaries.httpPassword },
      },
      vision: { baseURL: canaries.visionHost, model: 'vision-m', apiKey: canaries.visionKey },
      judge: { baseURL: canaries.judgeHost, model: 'judge-m', apiKey: canaries.judgeKey },
      captureDialogs: true,
      allowEvaluate: false,
      outputDir: '/tmp/jev-canary-out',
      fileRoots: ['/tmp/jev-canary-root'],
    };

    // 1. new JevBrowser(...) with all canary secrets + launch-only keys
    const directBrowser = new JevBrowser({ ...rawLaunchOptions, page: makeStubPage() });
    assertZeroCanaryLeak(directBrowser, 'new JevBrowser');
    assertZeroCanaryLeak(directBrowser.nativeBrowser, 'new JevBrowser -> nativeBrowser');
    assert.deepEqual(Object.keys(directBrowser.nativeBrowser.config).sort(), ['allowEvaluate', 'captureDialogs', 'fileRoots', 'outputDir']);

    // 2. JevBrowser.attachExternal(...)
    const externalBrowser = JevBrowser.attachExternal({ ...rawLaunchOptions, page: makeStubPage() }, async () => {});
    assertZeroCanaryLeak(externalBrowser, 'JevBrowser.attachExternal');
    assertZeroCanaryLeak(externalBrowser.nativeBrowser, 'JevBrowser.attachExternal -> nativeBrowser');

    // 3. stripLaunchOptions(...) + JevBrowser launch path
    const stripped = stripLaunchOptions(rawLaunchOptions);
    for (const forbiddenKey of ['cdpHeaders', 'cdpEndpoint', 'wsEndpoint', 'storageState', 'contextOptions', 'launchOptions', 'userDataDir', 'headless', 'browser']) {
      assert.equal(Object.hasOwn(stripped, forbiddenKey), false, `stripLaunchOptions must remove ${forbiddenKey}`);
    }
    const launchedLikeBrowser = new JevBrowser({ ...stripped, page: makeStubPage() });
    assertZeroCanaryLeak(launchedLikeBrowser, 'JevBrowser (stripped launch options)');
    assertZeroCanaryLeak(launchedLikeBrowser.nativeBrowser, 'JevBrowser (stripped launch options) -> nativeBrowser');

    // 4. NativeBrowser directly (even when passed a wider object with secrets)
    const stubPage = makeStubPage();
    const nativeBrowser = new NativeBrowser(
      {
        page: () => stubPage,
        select: async () => {},
        resolve: async () => {
          throw new Error('unused');
        },
        validateURL: async url => url,
      },
      rawLaunchOptions,
    );
    assertZeroCanaryLeak(nativeBrowser, 'NativeBrowser');
    assert.deepEqual(Object.keys(nativeBrowser.config).sort(), ['allowEvaluate', 'captureDialogs', 'fileRoots', 'outputDir']);

    // 5. OpenAIDecisionEngine (#endpoint, #apiKey, #headers hidden)
    const openai = new OpenAIDecisionEngine({
      baseURL: canaries.baseURL,
      apiKey: canaries.apiKey,
      model: 'gpt-canary',
      headers: { 'x-auth': canaries.headerVal },
    });
    assertZeroCanaryLeak(openai, 'OpenAIDecisionEngine');

    // 6. JevDecisionEngine (#clientConfig, #clientPromise hidden both before and after decide())
    let jevSeenHeader;
    const jev = new JevDecisionEngine({
      baseURL: canaries.baseURL,
      apiKey: canaries.apiKey,
      headers: { 'x-auth': canaries.headerVal },
      fetch: async (_u, init) => {
        jevSeenHeader = new Headers(init?.headers).get('x-auth');
        return Response.json({
          model: 'm',
          answers: { q: { choice: 'a', confidence: 0.9 } },
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    assertZeroCanaryLeak(jev, 'JevDecisionEngine (before decide)');
    await jev.decide({ state: { s: 1 }, questions: { q: { type: 'choice', criteria: { a: 'A' } } } });
    assert.equal(jevSeenHeader, canaries.headerVal);
    assertZeroCanaryLeak(jev, 'JevDecisionEngine (after decide)');

    // 7. SystemOneScreenJudge (#apiKey, #url hidden)
    const judge = new SystemOneScreenJudge({
      baseURL: canaries.judgeHost,
      model: 'judge-m',
      apiKey: canaries.judgeKey,
    });
    assertZeroCanaryLeak(judge, 'SystemOneScreenJudge');

    // 8. ChatCompletionsImageUnderstanding (#endpoint, #apiKey hidden)
    const vision = new ChatCompletionsImageUnderstanding({
      baseURL: canaries.visionHost,
      model: 'vision-m',
      apiKey: canaries.visionKey,
    });
    assertZeroCanaryLeak(vision, 'ChatCompletionsImageUnderstanding');
  });

  test('OpenAIDecisionEngine and JevDecisionEngine reject non-loopback plaintext HTTP when apiKey, userinfo, query, or custom headers are present', () => {
    assert.throws(
      () => new OpenAIDecisionEngine({ baseURL: 'http://remote.example/v1', apiKey: 'sk-test', model: 'm' }),
      { code: 'CONFIG' },
      'must reject non-loopback http:// with apiKey',
    );
    assert.throws(
      () => new OpenAIDecisionEngine({ baseURL: 'http://remote.example/v1', headers: { authorization: 'Bearer tok' }, model: 'm' }),
      { code: 'CONFIG' },
      'must reject non-loopback http:// with custom auth header',
    );
    assert.throws(
      () => new OpenAIDecisionEngine({ baseURL: 'http://remote.example/v1', headers: { 'x-custom': '1' }, model: 'm' }),
      { code: 'CONFIG' },
      'must reject non-loopback http:// with any custom header',
    );
    assert.throws(
      () => new OpenAIDecisionEngine({ baseURL: 'http://user:pass@remote.example/v1', model: 'm' }),
      { code: 'CONFIG' },
      'must reject http:// with URL userinfo',
    );
    assert.throws(
      () => new OpenAIDecisionEngine({ baseURL: 'http://remote.example/v1?key=secret', model: 'm' }),
      { code: 'CONFIG' },
      'must reject http:// with URL query parameters',
    );

    // Loopback HTTP with custom headers or apiKey and remote HTTPS with custom headers remain allowed.
    assert.doesNotThrow(() => new OpenAIDecisionEngine({ baseURL: 'http://127.0.0.1:8765/v1', headers: { authorization: 'Bearer tok' }, model: 'm' }));
    assert.doesNotThrow(() => new OpenAIDecisionEngine({ baseURL: 'https://remote.example/v1', headers: { authorization: 'Bearer tok' }, model: 'm' }));

    // JevDecisionEngine enforces the same HTTPS/loopback guard for apiKey, userinfo, query, and custom headers.
    assert.throws(
      () => new JevDecisionEngine({ baseURL: 'http://remote.example', apiKey: 'sk-test' }),
      { code: 'CONFIG' },
      'JevDecisionEngine must reject non-loopback http:// with apiKey',
    );
    assert.throws(
      () => new JevDecisionEngine({ baseURL: 'http://remote.example', headers: { authorization: 'Bearer tok' } }),
      { code: 'CONFIG' },
      'JevDecisionEngine must reject non-loopback http:// with custom auth header',
    );
    assert.throws(
      () => new JevDecisionEngine({ baseURL: 'http://remote.example', headers: { 'x-custom': '1' } }),
      { code: 'CONFIG' },
      'JevDecisionEngine must reject non-loopback http:// with any custom header',
    );
    assert.throws(
      () => new JevDecisionEngine({ baseURL: 'http://user:pass@remote.example' }),
      { code: 'CONFIG' },
      'JevDecisionEngine must reject http:// with URL userinfo',
    );
    assert.throws(
      () => new JevDecisionEngine({ baseURL: 'http://remote.example?key=secret' }),
      { code: 'CONFIG' },
      'JevDecisionEngine must reject http:// with URL query parameters',
    );
    assert.doesNotThrow(() => new JevDecisionEngine({ baseURL: 'http://127.0.0.1:8765', headers: { authorization: 'Bearer tok' } }));
    assert.doesNotThrow(() => new JevDecisionEngine({ baseURL: 'https://remote.example', headers: { authorization: 'Bearer tok' } }));
    assert.doesNotThrow(() => new JevDecisionEngine({ baseURL: 'http://remote.example', headers: {} }));
  });

});
