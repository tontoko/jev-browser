import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { JevBrowser, OpenAIDecisionEngine, createDecisionEngine } from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

async function startMockOpenAI(t, handler) {
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const out = await handler(req, body);
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' });
    res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}/v1`;
}

test('OpenAIDecisionEngine drives JevBrowser.run end-to-end without JEV_API_KEY', async t => {
  const seenAuth = [];
  const seenModels = [];
  const baseURL = await startMockOpenAI(t, (req, body) => {
    seenAuth.push(req.headers.authorization);
    seenModels.push(body.model);
    const payload = JSON.parse(body.messages[1].content);
    const answers = {};
    for (const [id, q] of Object.entries(payload.questions)) {
      if (id === 'action') {
        const clickKey = Object.entries(q.criteria).find(([, c]) => c?.kind === 'click' && c.target?.name === 'Confirm')?.[0] ?? '__none__';
        answers[id] = { choice: clickKey, confidence: 0.96 };
      } else if (id.startsWith('effect_')) {
        answers[id] = { choice: 'commit', confidence: 0.94 };
      } else {
        answers[id] = { choice: Object.keys(q.criteria)[0], confidence: 0.9 };
      }
    }
    return {
      body: {
        id: 'chatcmpl-test',
        model: 'deepseek-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ answers }) } }],
        usage: { prompt_tokens: 120, completion_tokens: 24 },
      },
    };
  });

  const page = await browser.newPage();
  await page.setContent('<button onclick="document.body.dataset.ok=\'1\'">Confirm</button>');
  const core = new JevBrowser({
    page,
    provider: 'openai',
    baseURL,
    apiKey: 'sk-deepseek-test',
    model: 'deepseek-chat',
  });
  t.after(async () => { await core.close(); await page.close(); });

  const result = await core.run('Click Confirm.', {
    until: p => p.evaluate(() => document.body.dataset.ok === '1'),
    settleTimeoutMs: 200,
    timeoutMs: 6000,
  });

  assert.equal(result.status, 'complete');
  assert.equal(result.usage.inputTokens, 120);
  assert.equal(result.usage.outputTokens, 24);
  assert.deepEqual(seenModels, ['deepseek-chat']);
  assert.deepEqual(seenAuth, ['Bearer sk-deepseek-test']);
});

test('OpenAIDecisionEngine parses markdown-fenced JSON and rejects unknown choice keys', async t => {
  let mode = 'fenced';
  const baseURL = await startMockOpenAI(t, (_req, _body) => {
    if (mode === 'fenced') {
      return {
        body: {
          model: 'glm-5.3-flash',
          choices: [{ message: { content: '```json\n{"answers":{"q1":{"choice":"a1","confidence":0.91}}}\n```' } }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        },
      };
    }
    return {
      body: {
        model: 'glm-5.3-flash',
        choices: [{ message: { content: '{"answers":{"q1":{"choice":"invented_key","confidence":0.99}}}' } }],
      },
    };
  });

  const eng = new OpenAIDecisionEngine({ baseURL, model: 'glm-5.3-flash' });
  const req = { state: { task: 'test' }, questions: { q1: { type: 'choice', instructions: 'pick', criteria: { a1: 'ok', a2: 'no' } } } };

  const ok = await eng.decide(req);
  assert.equal(ok.answers.q1.choice, 'a1');
  assert.equal(ok.model, 'glm-5.3-flash');

  mode = 'invalid';
  await assert.rejects(() => eng.decide(req), err => err.code === 'INVALID_DECISION');
});

test('OpenAIDecisionEngine refuses sending API keys over plain HTTP to non-loopback hosts and never reads JEV_API_KEY', async () => {
  assert.throws(
    () => new OpenAIDecisionEngine({ baseURL: 'http://example.com/v1', apiKey: 'sk-secret', model: 'deepseek-chat' }),
    err => err.code === 'CONFIG',
  );
  const prevJev = process.env.JEV_API_KEY;
  const prevOpenAI = process.env.JEV_OPENAI_API_KEY;
  const prevStdOpenAI = process.env.OPENAI_API_KEY;
  process.env.JEV_API_KEY = 'should-not-leak';
  delete process.env.JEV_OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    let seenAuth;
    const eng = new OpenAIDecisionEngine({
      baseURL: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      fetch: async (_url, init) => {
        seenAuth = init?.headers?.authorization;
        return new Response(JSON.stringify({
          model: 'deepseek-chat',
          choices: [{ message: { content: '{"answers":{"q":{"choice":"yes","confidence":0.9}}}' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    await eng.decide({ state: {}, questions: { q: { type: 'choice', instructions: 'x', criteria: { yes: 'y', no: 'n' } } } });
    assert.equal(seenAuth, undefined);
  } finally {
    if (prevJev === undefined) delete process.env.JEV_API_KEY; else process.env.JEV_API_KEY = prevJev;
    if (prevOpenAI === undefined) delete process.env.JEV_OPENAI_API_KEY; else process.env.JEV_OPENAI_API_KEY = prevOpenAI;
    if (prevStdOpenAI === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevStdOpenAI;
  }
});

test('createDecisionEngine routes provider=openai to OpenAIDecisionEngine', () => {
  const eng = createDecisionEngine({ provider: 'openai', baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' });
  assert.ok(eng instanceof OpenAIDecisionEngine);
});

test('OpenAIDecisionEngine collapses many effect_* questions into a single action_effect question on the wire', async t => {
  let wireQuestionKeys = [];
  let wireHadStateActions = true;
  const baseURL = await startMockOpenAI(t, (_req, body) => {
    const payload = JSON.parse(body.messages[1].content);
    wireQuestionKeys = Object.keys(payload.questions);
    wireHadStateActions = Object.hasOwn(payload.state, 'actions');
    return {
      body: {
        model: 'deepseek-chat',
        choices: [{ message: { content: JSON.stringify({ answers: { action: { choice: 'a17', confidence: 0.92 }, action_effect: { choice: 'commit', confidence: 0.95 } } }) } }],
        usage: { prompt_tokens: 80, completion_tokens: 16 },
      },
    };
  });

  const eng = new OpenAIDecisionEngine({ baseURL, model: 'deepseek-chat' });
  const criteria = { __none__: 'none', __done__: 'done' };
  const questions = { action: { type: 'choice', instructions: 'pick', criteria } };
  for (let i = 0; i < 30; i++) {
    criteria[`a${i}`] = { kind: 'click', target: { id: `e0_${i}`, name: `Button ${i}` } };
    questions[`effect_a${i}`] = {
      type: 'choice',
      instructions: `Classify a${i}`,
      criteria: { advance: 'adv', commit: 'com', forbidden: 'forb' },
    };
  }
  const res = await eng.decide({ state: { task: 'click 17', actions: criteria }, questions });
  assert.deepEqual(wireQuestionKeys.sort(), ['action', 'action_effect']);
  assert.equal(wireHadStateActions, false, 'redundant state.actions should be stripped on wire');
  assert.equal(res.answers.action.choice, 'a17');
  assert.equal(res.answers.effect_a17.choice, 'commit');
  assert.equal(res.answers.effect_a0.choice, 'advance');
});

test('OpenAIDecisionEngine forwards extraBody and falls back when response_format returns HTTP 400', async t => {
  const seenBodies = [];
  const baseURL = await startMockOpenAI(t, (_req, body) => {
    seenBodies.push(body);
    if (body.response_format) {
      return { status: 400, body: { error: { message: 'response_format json_object not supported' } } };
    }
    return {
      body: {
        model: 'glm-5.3-flash',
        choices: [{ message: { content: '{"answers":{"q":{"choice":"ok","confidence":0.9}}}' } }],
      },
    };
  });

  const eng = new OpenAIDecisionEngine({
    baseURL,
    model: 'glm-5.3-flash',
    extraBody: { thinking: { type: 'disabled' } },
  });
  const res = await eng.decide({ state: {}, questions: { q: { type: 'choice', instructions: 'pick', criteria: { ok: 'yes', no: 'no' } } } });
  assert.equal(res.answers.q.choice, 'ok');
  assert.equal(seenBodies.length, 2);
  assert.deepEqual(seenBodies[0].thinking, { type: 'disabled' });
  assert.ok(seenBodies[0].response_format);
  assert.equal(seenBodies[1].response_format, undefined);
});

test('OpenAIDecisionEngine rejects bare strings, omitted confidence, and out-of-range or non-finite confidence with INVALID_DECISION', async () => {
  const req = {
    state: { task: 'test' },
    questions: { q1: { type: 'choice', instructions: 'pick', criteria: { a1: 'ok', a2: 'no' } } },
  };
  const invalidPayloads = [
    '{"answers":{"q1":"a1"}}',
    '{"answers":{"q1":{"choice":"a1"}}}',
    '{"answers":{"q1":{"choice":"a1","confidence":null}}}',
    '{"answers":{"q1":{"choice":"a1","confidence":"0.9"}}}',
    '{"answers":{"q1":{"choice":"a1","confidence":-0.01}}}',
    '{"answers":{"q1":{"choice":"a1","confidence":1.01}}}',
    '{"answers":{"q1":{"choice":"a1","confidence":1e309}}}',
    '{"answers":{"q1":{"choice":"a1","confidence":NaN}}}',
  ];
  for (const content of invalidPayloads) {
    const eng = new OpenAIDecisionEngine({
      baseURL: 'http://127.0.0.1:9/v1',
      model: 'test-model',
      fetch: async () => new Response(JSON.stringify({
        model: 'test-model',
        choices: [{ message: { content } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    await assert.rejects(
      () => eng.decide(req),
      err => err.code === 'INVALID_DECISION',
      `Expected INVALID_DECISION for payload: ${content}`,
    );
  }

  for (const confidence of [0, 0.5, 1]) {
    const eng = new OpenAIDecisionEngine({
      baseURL: 'http://127.0.0.1:9/v1',
      model: 'test-model',
      fetch: async () => new Response(JSON.stringify({
        model: 'test-model',
        choices: [{ message: { content: JSON.stringify({ answers: { q1: { choice: 'a1', confidence } } }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const res = await eng.decide(req);
    assert.equal(res.answers.q1.choice, 'a1');
    assert.equal(res.answers.q1.confidence, confidence);
  }
});
