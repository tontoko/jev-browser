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

test('canonical normalization replays across numeric routes/tracking params/whitespace, guards quoted act() bindings, and aborts on pageFingerprint mismatch', async t => {
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (reqUrl.pathname === '/customers/9999/edit') {
      res.end(`<!doctype html><html><body><h1>Customer Locked</h1><button id="save" onclick="document.getElementById('out').textContent='WRONG_CLICK'">Save</button><button id="back" onclick="document.getElementById('out').textContent='BACK'">Back</button><p id="out"></p></body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body><h1>Edit Customer</h1><form id="f"><label>Student name <input name="student" type="text" required></label><button type="submit">Save</button><button type="button" id="del">Delete</button></form><p id="out"></p><script>document.getElementById('f').onsubmit=e=>{e.preventDefault();document.getElementById('out').textContent='SAVED:'+new FormData(e.target).get('student');};document.getElementById('del').onclick=()=>{document.getElementById('out').textContent='DELETED';};</script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let llmCalls = 0;
  const decider = {
    async decide(request, opts) {
      llmCalls++;
      return engine((q, r, id) => {
        if (id.startsWith('bind_')) return r.state.page.elements.find(e => e.name === 'Student name')?.id ?? '__none__';
        if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
        if (id === 'action') {
          const task = String(r.state.task ?? '');
          if (task.includes('Fill "')) return c => c?.kind === 'fill';
          if (task.includes('Delete')) return c => c?.kind === 'click' && c?.target?.name === 'Delete';
          if (r.state.page.texts.some(x => x.text === 'Customer Locked')) return c => c?.kind === 'click' && c?.target?.name === 'Back';
          return c => c?.kind === 'click' && c?.target?.name === 'Save';
        }
        return '__none__';
      }).decide(request, opts);
    },
  };
  const store = new MemoryTrajectoryStore();
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  // 1. Numeric route + tracking params + whitespace -> zero LLM calls on warm run()
  await page.goto(`${origin}/customers/1042/edit?utm_source=email&fbclid=abc&tab=info`);
  const run1 = await core.run('Fill  the student name and submit.', {
    values: { student: 'Alice' }, trajectory: store,
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:Alice', settleTimeoutMs: 500, timeoutMs: 8000,
  });
  assert.equal(run1.status, 'complete');
  assert.equal(run1.replay?.hit, false);
  const callsAfterRun1 = llmCalls;
  await page.goto(`${origin}/customers/9876/edit?gclid=xyz&mc_cid=123&mc_eid=456&tab=info`);
  const run2 = await core.run('  Fill the student name and submit. ', {
    values: { student: 'Bob' }, trajectory: store,
    until: async p => (await p.locator('#out').textContent()) === 'SAVED:Bob', settleTimeoutMs: 500, timeoutMs: 8000,
  });
  assert.equal(run2.status, 'complete');
  assert.equal(run2.replay?.hit, true);
  assert.equal(llmCalls, callsAfterRun1, 'Warm run across numeric route, tracking params, and whitespace must use zero LLM calls');

  // 2. Quoted fill act() replays with zero LLM calls; quoted label clicks never collide
  const actStore = new MemoryTrajectoryStore();
  await page.goto(`${origin}/customers/1042/edit`);
  const callsBeforeFill = llmCalls;
  await core.act('Fill "Alice" into Student name', { trajectory: actStore, timeoutMs: 8000 });
  assert.equal(await page.locator('input[name="student"]').inputValue(), 'Alice');
  assert.equal(llmCalls, callsBeforeFill + 1);
  await page.goto(`${origin}/customers/9876/edit`);
  await core.act('Fill "Bob" into Student name', { trajectory: actStore, timeoutMs: 8000 });
  assert.equal(await page.locator('input[name="student"]').inputValue(), 'Bob');
  assert.equal(llmCalls, callsBeforeFill + 1, 'Quoted fill act() must replay with zero LLM calls');
  await core.act('Click "Save"', { trajectory: actStore, timeoutMs: 8000 });
  assert.equal(await page.locator('#out').textContent(), 'SAVED:Bob');
  const callsAfterSave = llmCalls;
  await core.act('Click "Delete"', { trajectory: actStore, timeoutMs: 8000 });
  assert.equal(await page.locator('#out').textContent(), 'DELETED', 'Click "Delete" must never replay Click "Save"');
  assert.equal(llmCalls, callsAfterSave + 1);

  // 3. Same numeric route rendering a different page state aborts before clicking via pageFingerprint mismatch
  const callsBeforeMismatch = llmCalls;
  await page.goto(`${origin}/customers/9999/edit`);
  await core.act('Click "Save"', { trajectory: actStore, timeoutMs: 8000 });
  assert.equal(await page.locator('#out').textContent(), 'BACK', 'Fingerprint mismatch must abort replay before clicking Save and fall back to LLM');
  assert.ok(llmCalls > callsBeforeMismatch);
});
