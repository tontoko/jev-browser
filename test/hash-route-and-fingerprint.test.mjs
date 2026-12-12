import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  JevBrowser,
  MemoryTrajectoryStore,
  actTrajectoryKeyFor,
  extractTrajectory,
  pageFingerprint,
} from '../dist/index.js';
import { attemptTrajectoryReplay } from '../dist/trajectory.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

async function startHashSpaServer(t) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
        <main id="app"></main>
        <p id="status"></p>
        <script>
          window.__events = [];
          function render() {
            const hash = location.hash || '#/step-1';
            const route = hash.split('?')[0];
            const app = document.getElementById('app');
            if (route === '#/step-1') {
              app.innerHTML = '<h1>Wizard Step 1</h1><label>Name <input name="name" type="text"></label><button id="btn">Save</button>';
              document.getElementById('btn').onclick = () => { window.__events.push('step-1-saved'); location.hash = '#/step-2?token=secret_step2'; };
            } else if (route === '#/step-2') {
              app.innerHTML = '<h1>Wizard Step 2</h1><label>Role <input name="role" type="text"></label><button id="btn">Save</button>';
              document.getElementById('btn').onclick = () => { window.__events.push('step-2-saved'); location.hash = '#/done'; };
            } else if (route === '#/done') {
              app.innerHTML = '<h1>All Done</h1><p id="done-msg">WIZARD_COMPLETE</p>';
            } else if (route === '#/profile') {
              app.innerHTML = '<h1>Profile Settings</h1><label>Display Name <input name="displayName" type="text"></label><button id="btn">Continue</button>';
              document.getElementById('btn').onclick = () => { window.__events.push('PROFILE_SAVED'); document.getElementById('status').textContent = 'PROFILE_SAVED'; };
            } else if (route === '#/danger') {
              app.innerHTML = '<h1>Danger Zone</h1><label>Confirm Delete <input name="confirmDelete" type="text"></label><button id="btn">Continue</button>';
              document.getElementById('btn').onclick = () => { window.__events.push('ACCOUNT_DELETED'); document.getElementById('status').textContent = 'ACCOUNT_DELETED'; };
            }
          }
          window.addEventListener('hashchange', render);
          render();
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/`;
}

async function startStatefulSameUrlSpaServer(t) {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html><body>
        <main id="app"></main>
        <p id="status"></p>
        <script>
          window.__clicks = [];
          window.__setView = function(view) {
            const app = document.getElementById('app');
            if (view === 'profile') {
              app.innerHTML = '<h1>Profile View</h1><label>Bio <input name="bio" type="text"></label><button id="go">Continue</button>';
              document.getElementById('go').onclick = () => { window.__clicks.push('PROFILE_OK'); document.getElementById('status').textContent = 'PROFILE_OK'; };
            } else {
              app.innerHTML = '<h1>Danger Delete View</h1><label>Delete Reason <input name="deleteReason" type="text"></label><button id="go">Continue</button>';
              document.getElementById('go').onclick = () => { window.__clicks.push('WRONG_DELETE'); document.getElementById('status').textContent = 'WRONG_DELETE'; };
            }
          };
          window.__setView('profile');
        </script>
      </body></html>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/app`;
}

test('snapshotDiff reports urlChanged: true with sanitized hash routes across #/step-1 -> #/step-2', async t => {
  const baseUrl = await startHashSpaServer(t);
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(`${baseUrl}#/step-1?access_token=secret_tok`);
  const s1 = await core.snapshot();
  assert.equal(s1.url, `${baseUrl}#/step-1`);
  assert.equal(s1.url.includes('secret_tok'), false);

  await page.click('#btn');
  const diff = await core.snapshotDiff(s1);
  assert.equal(diff.urlChanged, true);
  assert.equal(diff.fromUrl, `${baseUrl}#/step-1`);
  assert.equal(diff.toUrl, `${baseUrl}#/step-2`);
  assert.equal(diff.toUrl.includes('secret_step2'), false);
});

test('multi-step run() on hash-routed SPA wizard completes identical Save buttons on #/step-1 and #/step-2 and replays with pre-action fingerprints', async t => {
  const baseUrl = await startHashSpaServer(t);
  const store = new MemoryTrajectoryStore();
  let llmCalls = 0;
  const decider = {
    async decide(request, opts) {
      llmCalls++;
      return engine((q, r, id) => {
        if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.kind === 'click' ? 'commit' : 'advance';
        if (id === 'action') return c => c?.kind === 'click' && c?.target?.name === 'Save';
        return '__none__';
      }).decide(request, opts);
    },
  };
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(`${baseUrl}#/step-1`);
  const run1 = await core.run('Click Save on each wizard step until done.', {
    trajectory: store,
    until: async p => (await p.locator('#done-msg').count()) > 0,
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(run1.status, 'complete');
  assert.equal(run1.steps.length, 2);
  assert.equal(run1.replay?.hit, false);
  const saved = store.get(run1.replay.key);
  assert.ok(saved && saved.steps.length === 2);
  assert.ok(saved.steps[0].route.endsWith('#/step-1'), `expected pre-action route #/step-1, got ${saved.steps[0].route}`);
  assert.ok(saved.steps[1].route.endsWith('#/step-2'), `expected pre-action route #/step-2, got ${saved.steps[1].route}`);
  assert.ok(typeof saved.steps[0].fingerprint === 'string' && saved.steps[0].fingerprint.length > 0);
  assert.ok(typeof saved.steps[1].fingerprint === 'string' && saved.steps[1].fingerprint.length > 0);
  assert.notEqual(saved.steps[0].fingerprint, saved.steps[1].fingerprint);

  // Warm replay completes with zero LLM calls.
  const callsAfterCold = llmCalls;
  await page.goto(`${baseUrl}#/step-1`);
  const run2 = await core.run('Click Save on each wizard step until done.', {
    trajectory: store,
    until: async p => (await p.locator('#done-msg').count()) > 0,
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });
  assert.equal(run2.status, 'complete');
  assert.equal(run2.replay?.hit, true);
  assert.equal(llmCalls, callsAfterCold);
});

test('act() isolates /#/profile and /#/danger into distinct trajectory keys and never replays profile onto danger', async t => {
  const baseUrl = await startHashSpaServer(t);
  const store = new MemoryTrajectoryStore();
  let llmCalls = 0;
  const decider = {
    async decide(request, opts) {
      llmCalls++;
      return engine((q, r, id) => {
        if (id === 'action') {
          if (r.state.page.url.includes('#/danger')) return '__none__';
          return c => c?.kind === 'click' && c?.target?.name === 'Continue';
        }
        return '__none__';
      }).decide(request, opts);
    },
  };
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  const profileKey = actTrajectoryKeyFor('Click Continue', `${baseUrl}#/profile`, []);
  const dangerKey = actTrajectoryKeyFor('Click Continue', `${baseUrl}#/danger`, []);
  assert.notEqual(profileKey, dangerKey);

  await page.goto(`${baseUrl}#/profile`);
  const act1 = await core.act('Click Continue', { trajectory: store, timeoutMs: 8000 });
  assert.equal(act1.status, 'executed');
  assert.equal(await page.locator('#status').textContent(), 'PROFILE_SAVED');
  const savedProfile = store.get(profileKey);
  assert.ok(savedProfile?.steps[0]?.fingerprint, 'act() must record pre-action pageFingerprint');
  assert.ok(savedProfile.steps[0].route.endsWith('#/profile'));

  // Navigate to /#/danger: must NOT hit /#/profile trajectory and must NOT trigger ACCOUNT_DELETED.
  const callsBeforeDanger = llmCalls;
  await page.goto(`${baseUrl}#/danger`);
  await assert.rejects(() => core.act('Click Continue', { trajectory: store, timeoutMs: 8000 }), err => err.code === 'NO_MATCH');
  assert.ok(llmCalls > callsBeforeDanger, 'must fall back to decision engine on /#/danger');
  const events = await page.evaluate(() => window.__events);
  assert.equal(events.includes('ACCOUNT_DELETED'), false, 'ACCOUNT_DELETED must never be triggered');
});

test('same-URL stateful SPA view change fails pageFingerprint check, skips repair, and falls back without clicking wrong control', async t => {
  const url = await startStatefulSameUrlSpaServer(t);
  const store = new MemoryTrajectoryStore();
  let repairCalls = 0;
  let llmCalls = 0;
  const repairEngine = {
    async decide() {
      repairCalls++;
      return { answers: { repair: { choice: 'c0', confidence: 0.99 } }, model: 'mock-repair' };
    },
  };
  const decider = {
    async decide(request, opts) {
      llmCalls++;
      return engine((q, r, id) => {
        if (id === 'action') {
          const isDanger = r.state.page.texts.some(txt => txt.text.includes('Danger Delete View'));
          return isDanger ? '__none__' : (c => c?.kind === 'click' && c?.target?.name === 'Continue');
        }
        return '__none__';
      }).decide(request, opts);
    },
  };
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(url);
  const snapProfile = await core.snapshot();
  const actProfile = await core.act('Click Continue', { trajectory: store, timeoutMs: 8000 });
  assert.equal(actProfile.status, 'executed');
  assert.equal(await page.locator('#status').textContent(), 'PROFILE_OK');

  // Switch SPA view in-place at the exact same URL (neither pathname nor hash changes).
  await page.evaluate(() => window.__setView('danger'));
  const snapDanger = await core.snapshot();
  assert.equal(snapDanger.url, snapProfile.url);
  assert.notEqual(pageFingerprint(snapProfile), pageFingerprint(snapDanger));

  const callsBefore = llmCalls;
  await assert.rejects(
    () => core.act('Click Continue', { trajectory: { store, selfHeal: true, repairEngine }, timeoutMs: 8000 }),
    err => err.code === 'NO_MATCH',
  );
  assert.equal(repairCalls, 0, 'fingerprint mismatch must refuse repair and fail closed');
  assert.ok(llmCalls > callsBefore, 'fingerprint mismatch must fall back to decision engine');
  const clicks = await page.evaluate(() => window.__clicks);
  assert.equal(clicks.includes('WRONG_DELETE'), false, 'wrong control must never be clicked');
});

test('legacy version 1 trajectory without fingerprint enforces hash-aware route check and populates fingerprint on re-record', async t => {
  const baseUrl = await startHashSpaServer(t);
  const store = new MemoryTrajectoryStore();
  let llmCalls = 0;
  const decider = {
    async decide(request, opts) {
      llmCalls++;
      return engine((q, r, id) => {
        if (id === 'action') return c => c?.kind === 'click' && c?.target?.name === 'Continue';
        return '__none__';
      }).decide(request, opts);
    },
  };
  const page = await browser.newPage();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  await page.goto(`${baseUrl}#/profile`);
  const act1 = await core.act('Click Continue', { trajectory: store, timeoutMs: 8000 });
  const key = actTrajectoryKeyFor('Click Continue', `${baseUrl}#/profile`, []);
  // Build a legacy v1 record without fingerprint via extractTrajectory without stepContexts.
  const legacy = extractTrajectory(key, 'Click Continue', `${baseUrl}#/profile`, [act1]);
  assert.equal(legacy.steps[0].fingerprint, undefined);
  assert.ok(legacy.steps[0].route.endsWith('#/profile'));
  store.set(key, legacy);

  // Replays on matching hash route with 0 LLM calls.
  const callsBefore = llmCalls;
  await page.goto(`${baseUrl}#/profile`);
  const replayed = await core.act('Click Continue', { trajectory: store, timeoutMs: 8000 });
  assert.equal(replayed.status, 'executed');
  assert.equal(llmCalls, callsBefore);

  // Fails route check when current page is on #/danger.
  await page.goto(`${baseUrl}#/danger`);
  const attempt = await attemptTrajectoryReplay(
    {
      page: () => page,
      capture: async () => {
        const snap = await core.snapshot();
        return { page, frames: new Map(), data: snap, refs: new Map(), rawURL: page.url(), changeKeys: {}, dispose: async () => {}, reread: async () => { throw new Error('unused'); } };
      },
      operation: () => ({ signal: new AbortController().signal, timeoutMs: 500 }),
      perform: async () => { throw new Error('must not perform on mismatched hash route'); },
      assert: async () => {},
    },
    legacy,
    'Click Continue',
    { settleTimeoutMs: 100 },
  );
  assert.equal(attempt.status, 'failed');
  assert.equal(attempt.failedStepIndex, 0);
});
