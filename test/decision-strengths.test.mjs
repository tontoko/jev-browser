import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JevBrowser,
  OpenAIDecisionEngine,
  TieredDecisionEngine,
  SqliteTrajectoryStore,
  BrowserError,
} from '../dist/index.js';
import { decideFrontier, emptyDecisionUsage } from '../dist/frontier.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

test('TieredDecisionEngine uses fast primary for high confidence and escalates low-confidence, stuckAction, and errors', async () => {
  let primaryCalls = 0;
  let escalationCalls = 0;
  let primaryMode = 'confident';

  const primary = {
    async decide(req) {
      primaryCalls++;
      if (primaryMode === 'error') throw new BrowserError('PROVIDER_ERROR', 'primary down', { retryable: true });
      const answers = {};
      for (const [id, q] of Object.entries(req.questions)) {
        const first = Object.keys(q.criteria)[0];
        answers[id] = { choice: first, confidence: primaryMode === 'uncertain' && id === 'q2' ? 0.62 : 0.94 };
      }
      return { answers, model: 'fast-decision-model', usage: { input_tokens: 40, output_tokens: 4 }, elapsedMs: 120 };
    },
  };
  const escalation = {
    async decide(req) {
      escalationCalls++;
      const answers = {};
      for (const [id, q] of Object.entries(req.questions)) {
        const keys = Object.keys(q.criteria);
        answers[id] = { choice: keys[keys.length - 1], confidence: 0.96 };
      }
      return { answers, model: 'strong-llm', usage: { input_tokens: 200, output_tokens: 30 }, elapsedMs: 900 };
    },
  };

  const tiered = new TieredDecisionEngine({ primary, escalation, escalateBelowConfidence: 0.85 });
  const makeReq = (state = {}) => ({
    state,
    questions: {
      q1: { type: 'choice', instructions: 'first', criteria: { a: 'A', b: 'B' } },
      q2: { type: 'choice', instructions: 'second', criteria: { x: 'X', y: 'Y' } },
    },
  });

  // 1. High confidence -> primary only, 0 escalations
  const r1 = await tiered.decide(makeReq());
  assert.equal(r1.answers.q1.choice, 'a');
  assert.equal(r1.answers.q2.choice, 'x');
  assert.equal(primaryCalls, 1);
  assert.equal(escalationCalls, 0);

  // 2. Partial low confidence (only q2 < 0.85) -> escalates ONLY q2, preserves q1 from primary
  primaryMode = 'uncertain';
  const r2 = await tiered.decide(makeReq());
  assert.equal(r2.answers.q1.choice, 'a');
  assert.equal(r2.answers.q2.choice, 'y');
  assert.equal(tiered.stats.escalatedOnConfidence, 1);

  // 3. stuckAction in state -> bypasses primary and routes straight to escalation
  primaryMode = 'confident';
  const beforePrimary = primaryCalls;
  const r3 = await tiered.decide(makeReq({ stuckAction: { attempts: 1 } }));
  assert.equal(primaryCalls, beforePrimary);
  assert.equal(r3.answers.q1.choice, 'b');
  assert.equal(tiered.stats.escalatedOnStuck, 1);

  // 4. Primary PROVIDER_ERROR -> fails over cleanly to escalation
  primaryMode = 'error';
  const r4 = await tiered.decide(makeReq());
  assert.equal(r4.answers.q1.choice, 'b');
  assert.equal(tiered.stats.escalatedOnError, 1);
});

async function startMultiStepServer(t, { submitLabel, statusText }) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
        <form id="f">
          <label>Lesson date <input name="date" type="date" value="2026-01-01" required></label>
          <label>Student <input name="student" type="text" required></label>
          <button type="submit">${submitLabel}</button>
        </form>
        <p id="status"></p>
        <p id="plan">Pro annual plan</p>
        <script>
          document.getElementById('f').onsubmit = e => {
            e.preventDefault();
            const fd = new FormData(e.target);
            document.getElementById('status').textContent = ${JSON.stringify(statusText)} + ':' + fd.get('date') + ':' + fd.get('student');
          };
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}/booking`;
}

test('trajectory 1-step self-healing repairs a renamed button in 1 Decision call and postAudit/postJudge validate final screen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-heal-'));
  const store = new SqliteTrajectoryStore(join(dir, 'traj.sqlite'));
  t.after(() => store.close());
  // Windows cannot delete an open WAL file: this hook runs after the store is closed.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));

  let repairCalls = 0;
  let fullRunCalls = 0;
  const repairEngine = {
    async decide(req) {
      repairCalls++;
      const q = req.questions.repair_target;
      const match = Object.entries(q.criteria).find(([, c]) => c && typeof c === 'object' && c.role === 'button');
      return {
        answers: { repair_target: { choice: match ? match[0] : '__none__', confidence: 0.93 } },
        model: 'fast-decision-repair',
        usage: { input_tokens: 60, output_tokens: 5 },
        elapsedMs: 140,
      };
    },
  };
  const mainEngine = {
    async decide(req, opts) {
      fullRunCalls++;
      return engine((q, r, id) => {
        if (id.startsWith('bind_')) {
          const names = ['Lesson date', 'Student'];
          return r.state.page.elements.find(e => e.name === names[Number(id.slice(5))])?.id ?? '__none__';
        }
        if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
        if (id === 'action') return c => c?.kind === 'click';
        return '__none__';
      }).decide(req, opts);
    },
  };
  const fakeJudge = {
    async judge(input) {
      return {
        probabilities: Object.fromEntries(Object.keys(input.items).map(id => [id, 0.97])),
        model: 'decision-screen-judge',
      };
    },
  };

  const url1 = await startMultiStepServer(t, { submitLabel: 'Save booking', statusText: 'CONFIRMED' });
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: mainEngine, judge: fakeJudge });
  t.after(async () => { await core.close(); await page.close(); });

  // Run 1: cold run records trajectory
  await page.goto(url1);
  const r1 = await core.run('Fill date and student, then save.', {
    values: { date: '2026-12-01', student: 'Alice' },
    trajectory: { store, repairEngine },
    until: async p => (await p.locator('#status').textContent()) === 'CONFIRMED:2026-12-01:Alice',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(r1.status, 'complete');
  const callsAfterRun1 = fullRunCalls;

  // Run 2: button renamed -> 1-step self-healing repairs ONLY the button (0 fullRunCalls, 1 repairCall!)
  // AND runs postAudit (deterministic exact locator match) + postJudge (1 parallel visual judge call)!
  const url2 = await startMultiStepServer(t, { submitLabel: 'Confirm reservation now', statusText: 'CONFIRMED' });
  await page.goto(url2);
  const r2 = await core.run('Fill date and student, then save.', {
    values: { date: '2026-12-15', student: 'Bob' },
    trajectory: { store, repairEngine, minRepairConfidence: 0.85 },
    until: async p => (await p.locator('#status').textContent()) === 'CONFIRMED:2026-12-15:Bob',
    postAudit: [
      { actual: { locator: page.locator('#plan') }, expected: 'Pro annual plan' },
      { actual: { locator: page.locator('#status') }, expected: 'CONFIRMED:2026-12-15:Bob' },
    ],
    postJudge: {
      items: { confirmation: 'Is the booking confirmation visible?', no_errors: 'Is the layout free of error banners?' },
      requireAllPass: true,
    },
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });

  assert.equal(r2.status, 'complete');
  assert.equal(r2.replay?.hit, true);
  assert.equal(r2.replay?.repairedSteps, 1);
  assert.equal(r2.replay?.fallbackSteps, 0);
  assert.equal(repairCalls, 1);
  assert.equal(fullRunCalls, callsAfterRun1, 'Full LLM runner must NOT be invoked when 1-step self-healing succeeds');
  assert.equal(r2.audit?.length, 2);
  assert.equal(r2.audit?.every(a => a.status === 'passed'), true);
  assert.equal(r2.judge?.passed, true);

  // Run 3: self-healed trajectory is now persisted -> 0 repairCalls AND 0 fullRunCalls!
  await page.goto(url2);
  const r3 = await core.run('Fill date and student, then save.', {
    values: { date: '2026-12-20', student: 'Carol' },
    trajectory: { store, repairEngine },
    until: async p => (await p.locator('#status').textContent()) === 'CONFIRMED:2026-12-20:Carol',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(r3.status, 'complete');
  assert.equal(r3.replay?.hit, true);
  assert.equal(r3.replay?.repairedSteps, 0);
  assert.equal(repairCalls, 1);
  assert.equal(fullRunCalls, callsAfterRun1);
});

test('TieredDecisionEngine keeps action and action_effect coherent when prepareRequest is active', async () => {
  const makeActionReq = (state = {}) => {
    const criteria = { __none__: 'none', __done__: 'done' };
    const questions = { action: { type: 'choice', instructions: 'pick', criteria } };
    for (let i = 0; i < 40; i++) {
      criteria[`a${i}`] = { kind: 'click', target: { id: `e0_${i}`, name: `Btn ${i}` } };
      questions[`effect_a${i}`] = { type: 'choice', instructions: `Effect ${i}`, criteria: { advance: 'adv', commit: 'com', forbidden: 'forb' } };
    }
    return { state: { task: 'tiered-compact', actions: criteria, ...state }, questions };
  };

  let primaryLowKey = 'action';
  const primarySeen = [];
  const escalationSeen = [];
  const makeOpenAI = (seen, responder) => new OpenAIDecisionEngine({
    baseURL: 'http://127.0.0.1:9/v1',
    model: 'test-model',
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const payload = JSON.parse(body.messages[1].content);
      seen.push({ keys: Object.keys(payload.questions), hasActions: Object.hasOwn(payload.state, 'actions') });
      return new Response(JSON.stringify({
        model: 'test-model',
        choices: [{ message: { content: JSON.stringify({ answers: responder(payload) }) } }],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  // Case 1: Both primary and escalation are OpenAIDecisionEngine -> shared prepareRequest compacts before chunking.
  const primary = makeOpenAI(primarySeen, () => ({
    action: { choice: 'a1', confidence: primaryLowKey === 'action' ? 0.5 : 0.95 },
    action_effect: { choice: 'advance', confidence: primaryLowKey === 'action_effect' ? 0.5 : 0.95 },
  }));
  const escalation = makeOpenAI(escalationSeen, () => ({
    action: { choice: 'a9', confidence: 0.97 },
    action_effect: { choice: 'forbidden', confidence: 0.96 },
  }));
  const tiered = new TieredDecisionEngine({ primary, escalation, escalateBelowConfidence: 0.85 });

  // 1a. Low-confidence `action` must escalate BOTH `action` and `action_effect` together.
  const usage1 = emptyDecisionUsage();
  const r1 = await decideFrontier(tiered, makeActionReq(), { signal: new AbortController().signal, usage: usage1, maxRequests: 1 });
  assert.equal(usage1.requests, 1);
  assert.deepEqual(primarySeen[0].keys, ['action', 'action_effect']);
  assert.equal(primarySeen[0].hasActions, false);
  assert.deepEqual(escalationSeen[0].keys, ['action', 'action_effect']);
  assert.equal(r1.answers.action.choice, 'a9');
  assert.equal(r1.answers.effect_a9.choice, 'forbidden');
  assert.equal(r1.answers.effect_a1.choice, 'advance');

  // 1b. Low-confidence `action_effect` must also escalate BOTH `action` and `action_effect` together.
  primaryLowKey = 'action_effect';
  const r2 = await decideFrontier(tiered, makeActionReq(), { signal: new AbortController().signal, usage: emptyDecisionUsage() });
  assert.deepEqual(escalationSeen[1].keys, ['action', 'action_effect']);
  assert.equal(r2.answers.action.choice, 'a9');
  assert.equal(r2.answers.effect_a9.choice, 'forbidden');

  // Case 2: Mixed tiers (non-compacting primary + OpenAI escalation) keep primary uncompacted,
  // while stuckAction fast-path compacts for escalation and confidence escalation compacts independently.
  const mixedPrimarySeen = [];
  const mixedEscalationSeen = [];
  const plainPrimary = {
    async decide(req) {
      mixedPrimarySeen.push(Object.keys(req.questions));
      const answers = {};
      for (const [id, q] of Object.entries(req.questions)) {
        answers[id] = { choice: id === 'action' ? 'a2' : Object.keys(q.criteria)[0], confidence: id === 'action' ? 0.4 : 0.95 };
      }
      return { answers, model: 'system-one' };
    },
  };
  const openaiEscalation = makeOpenAI(mixedEscalationSeen, () => ({
    action: { choice: 'a7', confidence: 0.96 },
    action_effect: { choice: 'commit', confidence: 0.94 },
  }));
  const mixed = new TieredDecisionEngine({ primary: plainPrimary, escalation: openaiEscalation, escalateBelowConfidence: 0.85 });

  // Normal step: primary receives uncompacted effect_*; escalation compacts independently on escalate.
  const r3 = await decideFrontier(mixed, makeActionReq(), { signal: new AbortController().signal, usage: emptyDecisionUsage() });
  assert.ok(mixedPrimarySeen[0].includes('effect_a0'), 'non-compacting primary must still receive effect_*');
  assert.deepEqual(mixedEscalationSeen[0].keys, ['action', 'action_effect']);
  assert.equal(r3.answers.action.choice, 'a7');
  assert.equal(r3.answers.effect_a7.choice, 'commit');

  // stuckAction fast-path: pre-chunk compaction forwards directly to escalation.
  const stuckUsage = emptyDecisionUsage();
  const r4 = await decideFrontier(mixed, makeActionReq({ stuckAction: { attempts: 1 } }), { signal: new AbortController().signal, usage: stuckUsage, maxRequests: 1 });
  assert.equal(stuckUsage.requests, 1);
  assert.deepEqual(mixedEscalationSeen[1].keys, ['action', 'action_effect']);
  assert.equal(r4.answers.action.choice, 'a7');
  assert.equal(r4.answers.effect_a7.choice, 'commit');
});
