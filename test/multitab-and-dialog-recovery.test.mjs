import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { ActorSessionPool, JevBrowser } from '../dist/index.js';
import { engine, fixtureBrowser, httpServer } from './helpers.mjs';

function makeMultitabServer() {
  return httpServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/api/report-data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, reportId: 'r-42' }));
      return;
    }
    if (path === '/report') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html>
        <html><head><title>Monthly Report</title></head>
        <body>
          <h1>Monthly Report Ready</h1>
          <button id="load">Fetch Details</button>
          <p id="status">idle</p>
          <script>
            document.getElementById('load').addEventListener('click', async () => {
              console.error('report-tab-console-error');
              const r = await fetch('/api/report-data');
              const data = await r.json();
              document.getElementById('status').textContent = 'loaded:' + data.reportId;
            });
          </script>
        </body></html>`);
      return;
    }
    if (path === '/forbidden') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><html><head><title>Forbidden</title></head><body><h1>Secret</h1></body></html>');
      return;
    }
    if (path === '/dialog') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html>
        <html><head><title>Dialog Tab</title></head>
        <body>
          <button id="alert-btn" onclick="alert('Blocking alert')">Open Alert</button>
        </body></html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html>
      <html><head><title>Dashboard</title></head>
      <body>
        <h1>Dashboard</h1>
        <a id="blank-link" href="/report" target="_blank">Open Report Blank</a>
        <button id="win-open" onclick="window.open('/report', '_blank')">Open Report Script</button>
        <a id="forbidden-link" href="/forbidden" target="_blank">Open Forbidden</a>
      </body></html>`);
  });
}

describe('Multi-tab metadata, switch_tab candidates, dialog close recovery, and actor-pool live pages', () => {
  test('closing a tab with a pending dialog clears DIALOG_PENDING and handle_dialog returns NO_DIALOG', async t => {
    const server = await makeMultitabServer();
    t.after(() => server.close());
    const browser = await fixtureBrowser();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const pageA = await context.newPage();
    await pageA.goto(server.url);
    const core = new JevBrowser({ page: pageA, captureDialogs: true });
    t.after(() => core.close());

    await core.native({ command: 'tabs', action: 'new', url: `${server.url}/dialog` });
    const pageB = core.page;
    assert.notEqual(pageB, pageA);

    const triggered = await core.native({ command: 'click', target: '#alert-btn' });
    assert.equal(triggered.status, 'dialog');
    await assert.rejects(core.native({ command: 'tabs', action: 'list' }), { code: 'DIALOG_PENDING' });

    await pageB.close();

    const listed = await core.native({ command: 'tabs', action: 'list' });
    assert.equal(listed.tabs.length, 1);
    await assert.rejects(core.native({ command: 'handle_dialog', accept: true }), { code: 'NO_DIALOG' });

    const selected = await core.native({ command: 'tabs', action: 'select', index: 0 });
    assert.equal(selected.tabs[0].selected, true);
    assert.equal(core.page, pageA);
    const snap = await core.snapshot();
    assert.equal(snap.title, 'Dashboard');
  });

  test('act() surfaces openedTabs without switching focus, and run() completes target=_blank and window.open() in 1 click + 1 switch_tab', async t => {
    const server = await makeMultitabServer();
    t.after(() => server.close());
    const browser = await fixtureBrowser();
    t.after(() => browser.close());

    // 1) act() returns openedTabs while staying on opener tab
    const ctx1 = await browser.newContext();
    const page1 = await ctx1.newPage();
    await page1.goto(server.url);
    const actEngine = engine((_q, _req, name) =>
      name === 'action' ? c => c.kind === 'click' && c.target?.name === 'Open Report Blank' : 'advance',
    );
    const core1 = new JevBrowser({ page: page1, engine: actEngine });
    t.after(() => core1.close());
    const actRes = await core1.act('Open Report Blank');
    assert.equal(actRes.status, 'executed');
    assert.equal(core1.page, page1, 'act() must keep focus on the opener page');
    assert.equal(actRes.openedTabs?.length, 1);
    assert.equal(actRes.openedTabs[0].index, 1);
    assert.equal(typeof actRes.openedTabs[0].pageId, 'number');
    assert.ok(actRes.openedTabs[0].url.endsWith('/report'));
    assert.equal(actRes.openedTabs[0].title, 'Monthly Report');
    await ctx1.close();

    // 2) run() with target="_blank" and window.open()
    for (const triggerName of ['Open Report Blank', 'Open Report Script']) {
      const ctx = await browser.newContext();
      const opener = await ctx.newPage();
      await opener.goto(server.url);
      const runEngine = engine((q, req, name) => {
        if (name.startsWith('effect_')) return 'advance';
        const switchEntry = Object.entries(q.criteria).find(
          ([, c]) => c && typeof c === 'object' && c.kind === 'switch_tab' && c.tab?.url?.endsWith('/report'),
        );
        if (switchEntry) return switchEntry[0];
        const triggerEntry = Object.entries(q.criteria).find(
          ([, c]) => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === triggerName,
        );
        return triggerEntry ? triggerEntry[0] : '__none__';
      });
      const core = new JevBrowser({ page: opener, engine: runEngine });
      try {
        const res = await core.run(`Open ${triggerName} and verify Monthly Report`, {
          until: async p => (await p.title().catch(() => '')) === 'Monthly Report',
        });
        assert.equal(res.status, 'complete');
        assert.equal(res.reason, 'verified');
        assert.equal(ctx.pages().length, 2, `${triggerName}: must open only one popup tab`);
        assert.equal(res.steps.length, 2);
        assert.equal(res.steps[0].plan.action.kind, 'click');
        assert.equal(res.steps[0].openedTabs?.length, 1);
        assert.equal(res.steps[1].plan.action.kind, 'switch_tab');
        assert.equal(runEngine.requests[1].state.tabs?.length, 2);
        assert.equal(core.page.url(), `${server.url}/report`);
      } finally {
        await core.close();
        await ctx.close();
      }
    }
  });

  test('switch_tab enforces allowAction, allowCommand (tabs select), allowedDomains, and safetyPolicy', async t => {
    const server = await makeMultitabServer();
    t.after(() => server.close());
    const browser = await fixtureBrowser();
    t.after(() => browser.close());

    const makeSwitchEngine = () =>
      engine((q, _req, name) => {
        if (name.startsWith('effect_')) return 'advance';
        const sw = Object.entries(q.criteria).find(([, c]) => c && typeof c === 'object' && c.kind === 'switch_tab');
        return sw ? sw[0] : '__none__';
      });

    // allowAction denies switch_tab
    {
      const ctx = await browser.newContext();
      const opener = await ctx.newPage();
      await opener.goto(server.url);
      const tab2 = await ctx.newPage();
      await tab2.goto(`${server.url}/report`);
      const seenPlans = [];
      const core = new JevBrowser({
        page: opener,
        engine: makeSwitchEngine(),
        allowAction: plan => {
          seenPlans.push(plan.action.kind);
          return plan.action.kind !== 'switch_tab';
        },
      });
      await assert.rejects(core.run('Switch to report tab', { until: () => false }), { code: 'ACTION_DENIED' });
      assert.deepEqual(seenPlans, ['switch_tab']);
      assert.equal(core.page, opener);
      await core.close();
      await ctx.close();
    }

    // allowCommand sees { command: 'tabs', action: 'select', index: 1 } and can deny it
    {
      const ctx = await browser.newContext();
      const opener = await ctx.newPage();
      await opener.goto(server.url);
      const tab2 = await ctx.newPage();
      await tab2.goto(`${server.url}/report`);
      const seenCommands = [];
      const core = new JevBrowser({
        page: opener,
        engine: makeSwitchEngine(),
        allowCommand: cmd => {
          seenCommands.push(cmd);
          return !(cmd.command === 'tabs' && cmd.action === 'select');
        },
      });
      await assert.rejects(core.run('Switch to report tab', { until: () => false }), { code: 'ACTION_DENIED' });
      assert.ok(seenCommands.some(c => c.command === 'tabs' && c.action === 'select' && c.index === 1));
      assert.equal(core.page, opener);
      await core.close();
      await ctx.close();
    }

    // safetyPolicy blocks switching to a tab matching blockedUrlPatterns
    {
      const ctx = await browser.newContext();
      const opener = await ctx.newPage();
      await opener.goto(server.url);
      const forbidden = await ctx.newPage();
      await forbidden.goto(`${server.url}/forbidden`);
      const core = new JevBrowser({
        page: opener,
        engine: makeSwitchEngine(),
        allowUnverifiedRedirects: true,
        safetyPolicy: { blockedUrlPatterns: ['*/forbidden*'] },
      });
      await assert.rejects(core.run('Switch to forbidden tab', { until: () => false }), { code: 'ACTION_DENIED' });
      assert.equal(core.page, opener);
      assert.ok(core.getBlockedPolicyEvents().some(e => e.url.endsWith('/forbidden')));
      await core.close();
      await ctx.close();
    }

    // allowedDomains blocks switching to a tab outside the allowlist
    {
      const ctx = await browser.newContext();
      const opener = await ctx.newPage();
      await opener.goto(server.url);
      const tab2 = await ctx.newPage();
      await tab2.goto(`${server.url}/report`);
      const core = new JevBrowser({
        page: opener,
        engine: makeSwitchEngine(),
        allowUnverifiedRedirects: true,
        allowedDomains: ['allowed.example.test'],
      });
      await assert.rejects(core.run('Switch to report tab', { until: () => false }), { code: 'ACTION_DENIED' });
      assert.equal(core.page, opener);
      await core.close();
      await ctx.close();
    }
  });

  test('expectNetwork and consoleErrors capture events on a switched popup tab and detach cleanly on completion and error', async t => {
    const server = await makeMultitabServer();
    t.after(() => server.close());
    const browser = await fixtureBrowser();
    t.after(() => browser.close());
    const ctx = await browser.newContext();
    t.after(() => ctx.close());
    const opener = await ctx.newPage();
    await opener.goto(server.url);

    const runEngine = engine((q, _req, name) => {
      if (name.startsWith('effect_')) return 'advance';
      const fetchBtn = Object.entries(q.criteria).find(
        ([, c]) => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === 'Fetch Details',
      );
      if (fetchBtn) return fetchBtn[0];
      const sw = Object.entries(q.criteria).find(
        ([, c]) => c && typeof c === 'object' && c.kind === 'switch_tab' && c.tab?.url?.endsWith('/report'),
      );
      if (sw) return sw[0];
      const openLink = Object.entries(q.criteria).find(
        ([, c]) => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === 'Open Report Blank',
      );
      return openLink ? openLink[0] : '__none__';
    });

    const core = new JevBrowser({ page: opener, engine: runEngine });
    t.after(() => core.close());

    const baseOpenerResp = opener.listenerCount('response');
    const baseOpenerConsole = opener.listenerCount('console');

    const res = await core.run('Open report, switch to it, and fetch details', {
      expectNetwork: { method: 'GET', url: '/api/report-data', status: 200 },
      captureConsoleErrors: true,
    });
    assert.equal(res.status, 'complete');
    assert.equal(res.reason, 'verified');
    assert.equal(res.matchedNetwork?.length, 1);
    assert.ok(res.matchedNetwork[0].url.endsWith('/api/report-data'));
    assert.ok(res.consoleErrors?.includes('report-tab-console-error'));

    const reportTab = core.page;
    assert.notEqual(reportTab, opener);
    assert.equal(opener.listenerCount('response'), baseOpenerResp, 'opener response listener must not leak');
    assert.equal(opener.listenerCount('console'), baseOpenerConsole, 'opener console listener must not leak');
    const baseReportResp = reportTab.listenerCount('response');
    const baseReportConsole = reportTab.listenerCount('console');

    // Also verify zero leaks on error after switching back
    const failEngine = engine((q, _req, name) => {
      if (name.startsWith('effect_')) return 'advance';
      const sw = Object.entries(q.criteria).find(([, c]) => c && typeof c === 'object' && c.kind === 'switch_tab');
      return sw ? sw[0] : '__none__';
    });
    const failCore = new JevBrowser({
      page: reportTab,
      engine: failEngine,
      allowAction: plan => {
        if (plan.action.kind === 'switch_tab') return true;
        return false;
      },
      allowCommand: () => false,
    });
    t.after(() => failCore.close());
    await assert.rejects(
      failCore.run('Switch tab and fail', { expectNetwork: { url: '/never' }, captureConsoleErrors: true }),
      { code: 'ACTION_DENIED' },
    );
    assert.equal(reportTab.listenerCount('response'), baseReportResp + 1, 'only failCore BrowserEvents response listener remains');
    assert.equal(reportTab.listenerCount('console'), baseReportConsole + 1, 'only failCore BrowserEvents console listener remains');
  });

  test('ActorSessionPool returns live replacement page after actor replaces tab 0 and closes owned pages safely', async t => {
    const server = await makeMultitabServer();
    t.after(() => server.close());
    const browser = await fixtureBrowser();
    t.after(() => browser.close());
    const context = await browser.newContext();
    t.after(() => context.close());

    const pool = new ActorSessionPool({ mode: 'shared-context', context });
    const session = await pool.acquire('alice');
    const initialPage = session.page;
    await session.browser.goto(server.url);

    // Open replacement tab and close initial tab 0
    await session.browser.native({ command: 'tabs', action: 'new', url: `${server.url}/report` });
    const replacementPage = session.browser.page;
    assert.notEqual(replacementPage, initialPage);
    await initialPage.close();

    // Live getter on existing session AND re-acquiring 'alice' must both return replacementPage without TAB_CLOSED
    assert.equal(session.page, replacementPage);
    const reacquired = await pool.acquire('alice');
    assert.equal(reacquired, session);
    assert.equal(reacquired.page, replacementPage);
    assert.equal(reacquired.page.isClosed(), false);

    // pool.close() completes cleanly even though initial ownedPage is already closed
    await pool.close();
    assert.equal(pool.isClosed, true);
    assert.equal(replacementPage.isClosed(), false, 'replacement tab not directly owned by pool is left intact safely');
  });
});
