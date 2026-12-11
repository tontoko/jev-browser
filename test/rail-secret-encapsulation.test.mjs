import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { inspect } from 'node:util';
import { JevBrowser } from '../dist/browser.js';
import { stripLaunchOptions } from '../dist/browser/node-launch.js';
import { JevDecisionEngine } from '../dist/decision.js';
import { ChatCompletionsImageUnderstanding } from '../dist/image-understanding.js';
import { NativeBrowser } from '../dist/native.js';
import { OpenAIDecisionEngine } from '../dist/openai-decision.js';
import { SystemOneScreenJudge } from '../dist/screen-judge.js';

describe('Secret encapsulation & transport security rails', () => {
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
    const jev = new JevDecisionEngine({
      baseURL: canaries.baseURL,
      apiKey: canaries.apiKey,
      fetch: async () =>
        Response.json({
          model: 'm',
          answers: { q: { choice: 'a', confidence: 0.9 } },
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
    });
    assertZeroCanaryLeak(jev, 'JevDecisionEngine (before decide)');
    await jev.decide({ state: { s: 1 }, questions: { q: { type: 'choice', criteria: { a: 'A' } } } });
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

  test('OpenAIDecisionEngine rejects non-loopback plaintext HTTP when apiKey, userinfo, query, or custom headers are present', () => {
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
  });
});
