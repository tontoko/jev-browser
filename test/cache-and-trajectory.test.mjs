import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JevBrowser,
  MemoryTrajectoryStore,
  JsonFileTrajectoryStore,
  SqliteDecisionCache,
  SqliteTrajectoryStore,
} from '../dist/index.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

async function startBookingServer(t, { uuid, csrf, today, submitLabel }) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
        <h1>Lesson ${uuid} (${today})</h1>
        <form id="f">
          <input type="hidden" name="csrf" value="${csrf}">
          <label>Lesson date <input name="date" type="date" value="2026-01-01" required></label>
          <label>Student name <input name="student" type="text" required></label>
          <button type="submit">${submitLabel}</button>
        </form>
        <p id="out"></p>
        <script>
          document.getElementById('f').onsubmit = e => {
            e.preventDefault();
            const fd = new FormData(e.target);
            document.getElementById('out').textContent = 'SAVED:' + fd.get('date') + ':' + fd.get('student');
          };
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}/lessons/${uuid}?csrf=${csrf}`;
}

test('semantic trajectory replays with zero LLM calls across dynamic ports/UUIDs/CSRF/dates and falls back on DOM drift', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-traj-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const store = new JsonFileTrajectoryStore(join(dir, 'trajectories.json'));

  let llmCalls = 0;
  const decider = {
    async decide(request, opts) {
      llmCalls++;
      const inner = engine((q, r, id) => {
        if (id.startsWith('bind_')) {
          const idx = Number(id.slice(5));
          const names = ['Lesson date', 'Student name'];
          return r.state.page.elements.find(e => e.name === names[idx])?.id ?? '__none__';
        }
        if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
        if (id === 'action') return c => c?.kind === 'click';
        return '__none__';
      });
      return inner.decide(request, opts);
    },
  };

  // Run 1: cold run on server 1 -> uses LLM, records semantic trajectory
  const url1 = await startBookingServer(t, {
    uuid: '550e8400-e29b-41d4-a716-446655440000',
    csrf: 'csrf_token_aaaaaaaaaaaaaaaaaaaaaa',
    today: '2026-12-01',
    submitLabel: 'Save booking',
  });
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(url1);
  const run1 = await core.run('Fill the lesson date and student name, then submit.', {
    values: { date: '2026-12-10', student: 'Alice' },
    trajectory: store,
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:2026-12-10:Alice',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(run1.status, 'complete');
  assert.equal(run1.replay?.hit, false);
  assert.ok(llmCalls > 0);

  // Run 2: different ephemeral port, UUID, CSRF, date, and new values -> ZERO LLM calls!
  const callsAfterRun1 = llmCalls;
  const url2 = await startBookingServer(t, {
    uuid: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    csrf: 'csrf_token_bbbbbbbbbbbbbbbbbbbbbb',
    today: '2026-12-05',
    submitLabel: 'Save booking',
  });
  await page.goto(url2);
  const run2 = await core.run('Fill the lesson date and student name, then submit.', {
    values: { date: '2026/12/20', student: 'Bob' },
    trajectory: store,
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:2026-12-20:Bob',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(run2.status, 'complete');
  assert.equal(run2.replay?.hit, true);
  assert.equal(run2.usage.requests, 0);
  assert.equal(llmCalls, callsAfterRun1, 'Run 2 must invoke zero LLM calls');

  // Run 3: DOM drift (submit button renamed) -> replays unchanged fields, falls back to LLM only for changed step, updates trajectory
  const url3 = await startBookingServer(t, {
    uuid: '7ba7b810-9dad-11d1-80b4-00c04fd430c9',
    csrf: 'csrf_token_cccccccccccccccccccccc',
    today: '2026-12-09',
    submitLabel: 'Confirm reservation',
  });
  await page.goto(url3);
  const run3 = await core.run('Fill the lesson date and student name, then submit.', {
    values: { date: '2026-12-25', student: 'Carol' },
    trajectory: { store, selfHeal: false },
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:2026-12-25:Carol',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(run3.status, 'complete');
  assert.equal(run3.replay?.hit, false);
  assert.ok(run3.replay.replayedSteps >= 2, 'Unchanged fields should be replayed before fallback');
  assert.ok(run3.replay.fallbackSteps >= 1, 'Renamed submit button should recover via LLM fallback');
  assert.ok(llmCalls > callsAfterRun1);

  // Run 4: updated trajectory now replays the renamed button with ZERO LLM calls again!
  const callsAfterRun3 = llmCalls;
  await page.goto(url3);
  const run4 = await core.run('Fill the lesson date and student name, then submit.', {
    values: { date: '2026-12-28', student: 'Dave' },
    trajectory: store,
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:2026-12-28:Dave',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(run4.status, 'complete');
  assert.equal(run4.replay?.hit, true);
  assert.equal(llmCalls, callsAfterRun3, 'Run 4 should replay updated trajectory with zero LLM calls');
});

test('SqliteDecisionCache and SqliteTrajectoryStore persist ACID records concurrently in WAL mode', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-sqlite-'));
  // Windows refuses to delete an open WAL file. Hooks run in registration order and a throwing hook
  // skips the rest, so one hook releases every handle before removing the directory, with retries.
  let page, core, cacheA, cacheB, trajA, trajB;
  t.after(async () => {
    await core?.close();
    await page?.close();
    await Promise.all([cacheA, cacheB, trajA, trajB].map(store => store?.close()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  });
  const cachePath = join(dir, 'cache.sqlite');
  const trajPath = join(dir, 'trajectories.db');

  cacheA = new SqliteDecisionCache(cachePath);
  cacheB = new SqliteDecisionCache(cachePath);
  trajA = new SqliteTrajectoryStore(trajPath);
  trajB = new SqliteTrajectoryStore(trajPath);

  await Promise.all([
    cacheA.set('k1', { answers: { a: { choice: 'x', confidence: 0.9 } }, model: 'm1' }),
    cacheB.set('k2', { answers: { a: { choice: 'y', confidence: 0.8 } }, model: 'm2' }),
    trajA.set('t1', { version: 1, key: 't1', instruction: 'i1', startRoute: 'http://localhost:<port>/a', steps: [], recordedAt: '2026-12-01T00:00:00Z' }),
    trajB.set('t2', { version: 1, key: 't2', instruction: 'i2', startRoute: 'http://localhost:<port>/b', steps: [], recordedAt: '2026-12-01T00:00:00Z' }),
  ]);

  assert.equal((await cacheA.get('k2'))?.answers.a.choice, 'y');
  assert.equal((await cacheB.get('k1'))?.answers.a.choice, 'x');
  assert.equal((await trajA.get('t2'))?.instruction, 'i2');
  assert.equal((await trajB.get('t1'))?.instruction, 'i1');
  assert.equal(await cacheA.count(), 2);
  assert.equal(await trajA.count(), 2);
  // Prune with 1h maxAge deletes nothing; prune with 0ms deletes entries created earlier
  assert.equal(await cacheA.prune(3_600_000), 0);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(await cacheA.prune(1), 2);
  assert.equal(await cacheA.count(), 0);

  // JevBrowser auto-selects SQLite stores when trajectoryFile ends with .sqlite
  const url = await startBookingServer(t, {
    uuid: '11111111-2222-3333-4444-555555555555',
    csrf: 'csrf_token_sqlite_1111111111111111',
    today: '2026-12-01',
    submitLabel: 'Save booking',
  });
  let calls = 0;
  const decider = {
    async decide(request, opts) {
      calls++;
      return engine((q, r, id) => {
        if (id.startsWith('bind_')) {
          const names = ['Lesson date', 'Student name'];
          return r.state.page.elements.find(e => e.name === names[Number(id.slice(5))])?.id ?? '__none__';
        }
        if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
        if (id === 'action') return c => c?.kind === 'click';
        return '__none__';
      }).decide(request, opts);
    },
  };
  page = await browser.newPage();
  core = new JevBrowser({ page, engine: decider, trajectoryFile: join(dir, 'auto.sqlite') });

  await page.goto(url);
  const r1 = await core.run('Fill the lesson date and student name, then submit.', {
    values: { date: '2026-12-11', student: 'Eve' },
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:2026-12-11:Eve',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(r1.status, 'complete');
  assert.equal(typeof r1.timings?.totalMs, 'number');
  assert.equal(typeof r1.timings?.observationMs, 'number');
  const callsAfter1 = calls;
  await page.goto(url);
  const r2 = await core.run('Fill the lesson date and student name, then submit.', {
    values: { date: '2026-12-12', student: 'Frank' },
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:2026-12-12:Frank',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(r2.status, 'complete');
  assert.equal(r2.replay?.hit, true);
  assert.equal(typeof r2.timings?.replayMs, 'number');
  assert.equal(calls, callsAfter1);
});

async function startApiBookingServer(t, state) {
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/bookings') {
      state.submitCount++;
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        if (state.statusCode >= 400) {
          res.writeHead(state.statusCode, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'backend failed' }));
          return;
        }
        res.writeHead(state.statusCode, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: state.submitCount }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
        <h1>Booking Form</h1>
        <form id="f">
          <label>Student name <input name="student" type="text" required></label>
          <button type="submit">Save booking</button>
        </form>
        <p id="out"></p>
        <script>
          document.getElementById('f').onsubmit = async e => {
            e.preventDefault();
            const fd = new FormData(e.target);
            const r = await fetch('/api/bookings', { method: 'POST', body: JSON.stringify({ student: fd.get('student') }) });
            document.getElementById('out').textContent = r.ok ? 'OK:' + fd.get('student') : 'ERR:' + r.status;
          };
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}/bookings`;
}

function makeStudentBookingDecider(counter) {
  return {
    async decide(request, opts) {
      counter.calls++;
      return engine((q, r, id) => {
        if (id.startsWith('bind_')) {
          return r.state.page.elements.find(e => e.name === 'Student name')?.id ?? '__none__';
        }
        if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
        if (id === 'action') return c => c?.kind === 'click';
        if (id === 'verify' || id === 'readback') return '__none__';
        return '__none__';
      }).decide(request, opts);
    },
  };
}

test('trajectory replay requires deterministic oracle, supports expectNetwork, and blocks false completion on failed backend', async t => {
  const store = new MemoryTrajectoryStore();
  const state = { statusCode: 201, submitCount: 0 };
  const url = await startApiBookingServer(t, state);
  const counter = { calls: 0 };
  const decider = makeStudentBookingDecider(counter);
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  // 1. Cold run with expectNetwork succeeds and records trajectory.
  await page.goto(url);
  const cold = await core.run('Fill the student name and submit.', {
    values: { student: 'Alice' },
    trajectory: store,
    expectNetwork: { method: 'POST', url: '/api/bookings', status: 201 },
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(cold.status, 'complete');
  assert.equal(cold.reason, 'verified');
  assert.equal(cold.replay?.hit, false);
  assert.equal(state.submitCount, 1);
  assert.ok(counter.calls > 0);

  // 2. Warm run with expectNetwork replays with zero LLM calls and caller condition verification.
  const callsAfterCold = counter.calls;
  await page.goto(url);
  const warmNet = await core.run('Fill the student name and submit.', {
    values: { student: 'Bob' },
    trajectory: store,
    expectNetwork: { method: 'POST', url: '/api/bookings', status: 201 },
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(warmNet.status, 'complete');
  assert.equal(warmNet.reason, 'verified');
  assert.equal(warmNet.verification?.source, 'caller');
  assert.equal(warmNet.verification?.basis, 'condition');
  assert.equal(warmNet.replay?.hit, true);
  assert.equal(warmNet.usage?.requests, 0);
  assert.deepEqual(warmNet.inputs, [{ path: '/student', applied: true, readback: false }]);
  assert.equal(warmNet.matchedNetwork?.length, 1);
  assert.equal(counter.calls, callsAfterCold, 'expectNetwork warm run must use zero LLM calls');
  assert.equal(state.submitCount, 2);

  // 3. Replay without until/expect skips zero-LLM replay (no duplicate submit) and fails closed when backend returns 500.
  state.statusCode = 500;
  const submitsBeforeNoOracle = state.submitCount;
  await page.goto(url);
  const noOracle = await core.run('Fill the student name and submit.', {
    values: { student: 'Carol' },
    trajectory: store,
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(noOracle.status, 'unverified', 'Oracle-less run must not falsely report complete on backend 500');
  assert.notEqual(noOracle.reason, 'ui-readback');
  assert.equal(noOracle.replay?.hit, false);
  assert.equal(noOracle.replay?.replayedSteps, 0, 'Oracle-less run must skip replay before runGoal');
  assert.equal(state.submitCount, submitsBeforeNoOracle + 1, 'Skipping replay avoids duplicate form submission');

  // 4. Failed backend submission with expectNetwork fails the replay oracle and never reports complete.
  await page.goto(url);
  const failedNet = await core.run('Fill the student name and submit.', {
    values: { student: 'Dave' },
    trajectory: store,
    expectNetwork: { method: 'POST', url: '/api/bookings', status: 201 },
    maxSteps: 3,
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.notEqual(failedNet.status, 'complete');
  assert.equal(failedNet.replay?.hit, false);
});

test('single-step act() trajectory replay succeeds with zero LLM calls without until/expect', async t => {
  const store = new MemoryTrajectoryStore();
  const state = { statusCode: 201, submitCount: 0 };
  const url = await startApiBookingServer(t, state);
  let llmCalls = 0;
  const decider = {
    async decide(request, opts) {
      llmCalls++;
      return engine((q, r, id) => {
        if (id === 'action') return c => c?.kind === 'click';
        return '__none__';
      }).decide(request, opts);
    },
  };
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(url);
  const act1 = await core.act('Click Save booking', { trajectory: store, timeoutMs: 8000 });
  assert.equal(act1.status, 'executed');
  assert.equal(llmCalls, 1);

  await page.goto(url);
  const act2 = await core.act('Click Save booking', { trajectory: store, timeoutMs: 8000 });
  assert.equal(act2.status, 'executed');
  assert.equal(llmCalls, 1, 'Second act() must replay with zero LLM calls');
});

test('stale cached trajectory missing a supplied input path cannot verify completion even if until is true', async t => {
  const store = new MemoryTrajectoryStore();
  const state = { statusCode: 201, submitCount: 0 };
  const url = await startApiBookingServer(t, state);
  const counter = { calls: 0 };
  const decider = makeStudentBookingDecider(counter);
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(url);
  const cold = await core.run('Fill the student name and submit.', {
    values: { student: 'Alice' },
    trajectory: store,
    until: async () => true,
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(cold.status, 'complete');
  const saved = store.get(cold.replay.key);
  assert.ok(saved && saved.steps.length >= 2);
  // Corrupt the cached trajectory to drop the fill step (keeping only the click step).
  const clickOnly = saved.steps.filter(step => step.kind !== 'fill');
  store.set(cold.replay.key, { ...saved, steps: clickOnly });

  const callsBefore = counter.calls;
  await page.goto(url);
  const warm = await core.run('Fill the student name and submit.', {
    values: { student: 'Bob' },
    trajectory: store,
    until: async () => true,
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(warm.replay?.hit, false, 'Stale trajectory missing /student must not verify as a replay hit');
  assert.ok(counter.calls > callsBefore, 'Missing supplied input must fall back to runGoal');
  assert.deepEqual(warm.inputs, [{ path: '/student', applied: true, readback: false }]);
});

async function startHtmlServer(t, render) {
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(render(req.url ?? '/')); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('multi-route SPA wizard records pre-action routes and replays with zero LLM calls under selfHeal false and true', async t => {
  const store = new MemoryTrajectoryStore();
  const base = await startHtmlServer(t, () => `<!doctype html><html><body><div id="app"></div><p id="done"></p><script>
    const render = () => {
      if (location.pathname === '/step-2') { app.innerHTML = '<h1>Step 2</h1><button id="fin">Finish</button>'; fin.onclick = () => { done.textContent = 'FINISHED'; }; }
      else { app.innerHTML = '<h1>Step 1</h1><button id="nxt">Next step</button>'; nxt.onclick = () => { history.pushState({}, '', '/step-2'); render(); }; }
    }; render();
  </script></body></html>`);
  let calls = 0;
  const decider = { async decide(req, opts) { calls++; return engine((q, r, id) => (id === 'action' ? c => c?.kind === 'click' : id.startsWith('effect_') ? 'advance' : '__none__')).decide(req, opts); } };
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  const opts = selfHeal => ({ trajectory: { store, selfHeal }, until: async p => (await p.locator('#done').textContent()) === 'FINISHED', settleTimeoutMs: 500, timeoutMs: 8000 });
  await page.goto(`${base}/step-1`);
  const cold = await core.run('Complete the two-step wizard.', opts(false));
  assert.equal(cold.status, 'complete');
  const saved = store.get(cold.replay.key);
  assert.equal(saved.steps.length, 2);
  assert.ok(saved.steps[0].route.endsWith('/step-1') && saved.steps[1].route.endsWith('/step-2'));

  for (const selfHeal of [false, true]) {
    const before = calls;
    await page.goto(`${base}/step-1`);
    const warm = await core.run('Complete the two-step wizard.', opts(selfHeal));
    assert.equal(warm.status, 'complete');
    assert.equal(warm.replay?.hit, true);
    assert.equal(warm.replay?.replayedSteps, 2);
    assert.equal(warm.replay?.repairedSteps, 0);
    assert.equal(calls, before, `selfHeal=${selfHeal} must replay with zero LLM calls`);
  }
});

test('disappearing table row and numeric plan drift refuse wrong-target clicks during replay', async t => {
  let showAlice = true, showTen = true;
  const base = await startHtmlServer(t, url => url.startsWith('/plans')
    ? `<!doctype html><html><body>${showTen ? '<button onclick="out.textContent=\'Plan $10\'">Plan $10</button>' : ''}<button onclick="out.textContent='Plan $99'">Plan $99</button><p id="out"></p></body></html>`
    : `<!doctype html><html><body><table>${showAlice ? '<tr><td>Alice</td><td><button onclick="out.textContent=\'del:Alice\'">Delete</button></td></tr>' : ''}<tr><td>Bob</td><td><button onclick="out.textContent='del:Bob'">Delete</button></td></tr></table><p id="out"></p></body></html>`);
  const page = await browser.newPage();
  const rowStore = new MemoryTrajectoryStore(), planStore = new MemoryTrajectoryStore();
  const rowCore = new JevBrowser({ page, engine: engine((q, r, id) => id === 'action' ? c => c?.target?.context?.includes('Alice') : id.startsWith('effect_') ? 'commit' : '__none__') });
  const planCore = new JevBrowser({ page, engine: engine((q, r, id) => id === 'action' ? c => c?.target?.name === 'Plan $10' : id.startsWith('effect_') ? 'commit' : '__none__') });
  t.after(async () => { await rowCore.close(); await planCore.close(); await page.close(); });

  await page.goto(`${base}/rows`);
  assert.equal((await rowCore.run('Delete Alice.', { trajectory: { store: rowStore, selfHeal: false }, until: async p => (await p.locator('#out').textContent()) === 'del:Alice', settleTimeoutMs: 500, timeoutMs: 8000 })).status, 'complete');
  showAlice = false;
  await page.goto(`${base}/rows`);
  const warmRow = await rowCore.run('Delete Alice.', { trajectory: { store: rowStore, selfHeal: false }, until: async p => (await p.locator('#out').textContent()) === 'del:Alice', maxSteps: 1, settleTimeoutMs: 500, timeoutMs: 8000 });
  assert.equal(warmRow.replay?.hit, false);
  assert.equal(await page.locator('#out').textContent(), '', 'Replay must never click Bob Delete button');

  await page.goto(`${base}/plans`);
  assert.equal((await planCore.run('Select Plan $10.', { trajectory: { store: planStore, selfHeal: false }, until: async p => (await p.locator('#out').textContent()) === 'Plan $10', settleTimeoutMs: 500, timeoutMs: 8000 })).status, 'complete');
  showTen = false;
  await page.goto(`${base}/plans`);
  const warmPlan = await planCore.run('Select Plan $10.', { trajectory: { store: planStore, selfHeal: false }, until: async p => (await p.locator('#out').textContent()) === 'Plan $10', maxSteps: 1, settleTimeoutMs: 500, timeoutMs: 8000 });
  assert.equal(warmPlan.replay?.hit, false);
  assert.equal(await page.locator('#out').textContent(), '', 'Replay must never click Plan $99');
});

test('cascading Country-to-City select discards stale cached snapshot and replays with zero LLM calls', async t => {
  const store = new MemoryTrajectoryStore();
  let asyncDelayMs = 0;
  const base = await startHtmlServer(t, () => `<!doctype html><html><body><form id="f">
    <label>Country <select name="country" id="country"><option value="">--</option><option value="jp">Japan</option></select></label>
    <label>City <select name="city" id="city"><option value="">--</option></select></label>
    <button type="submit">Submit</button></form><p id="out"></p><script>
    const fillCity = () => { city.innerHTML = country.value === 'jp' ? '<option value="">--</option><option value="tokyo">Tokyo</option>' : '<option value="">--</option>'; };
    country.onchange = () => (${asyncDelayMs} > 0 ? setTimeout(fillCity, ${asyncDelayMs}) : fillCity());
    f.onsubmit = e => { e.preventDefault(); out.textContent = country.value + ':' + city.value; };
  </script></body></html>`);
  let calls = 0;
  const decider = { async decide(req, opts) { calls++; return engine((q, r, id) => {
    if (id.startsWith('bind_')) {
      const pending = r.state.inputs.filter(x => !x.applied);
      const path = pending[Number(id.slice(5))]?.path;
      if (path === '/city' && !r.state.inputs.find(x => x.path === '/country')?.applied) return '__later__';
      return r.state.page.elements.find(e => e.name === (path === '/country' ? 'Country' : 'City'))?.id ?? '__none__';
    }
    if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
    return id === 'action' ? c => c?.kind === 'click' : '__none__';
  }).decide(req, opts); } };
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  const runOpts = { values: { country: 'Japan', city: 'Tokyo' }, trajectory: store, until: async p => (await p.locator('#out').textContent()) === 'jp:tokyo', settleTimeoutMs: 500, timeoutMs: 8000 };
  await page.goto(base);
  assert.equal((await core.run('Select country and city, then submit.', runOpts)).status, 'complete');
  for (const delayMs of [0, 35]) {
    asyncDelayMs = delayMs;
    const before = calls;
    await page.goto(base);
    const warm = await core.run('Select country and city, then submit.', runOpts);
    assert.equal(warm.status, 'complete');
    assert.equal(warm.replay?.hit, true);
    assert.equal(calls, before, `Cascading select (delay=${delayMs}ms) must replay with zero LLM calls`);
  }
});
