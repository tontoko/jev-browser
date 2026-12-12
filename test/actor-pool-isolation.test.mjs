import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ActorSessionPool, BrowserError, JevBrowser } from '../dist/index.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

function instrumentRoutes(context) {
  const counts = { route: 0, unroute: 0 };
  const origRoute = context.route.bind(context);
  const origUnroute = context.unroute.bind(context);
  context.route = (...args) => {
    counts.route += 1;
    return origRoute(...args);
  };
  context.unroute = (...args) => {
    counts.unroute += 1;
    return origUnroute(...args);
  };
  return counts;
}

test('shared-context pins actor pages: tabs select on another actor tab throws ACTION_DENIED and avoids BUSY', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());

  const pool = new ActorSessionPool({ mode: 'shared-context', context });
  t.after(() => pool.close());

  const actorA = await pool.acquire('actorA');
  const actorB = await pool.acquire('actorB');
  await actorA.page.setContent('<h1 id="owner">A</h1>');
  await actorB.page.setContent('<h1 id="owner">B</h1>');

  const pages = context.pages();
  const indexB = pages.indexOf(actorB.page);
  assert.ok(indexB >= 0);

  // Direct cross-actor tabs select fails with ACTION_DENIED and keeps actorA pinned.
  await assert.rejects(
    actorA.browser.native({ command: 'tabs', action: 'select', index: indexB }),
    error => error instanceof BrowserError && error.code === 'ACTION_DENIED',
  );
  assert.equal(actorA.browser.page, actorA.page);

  // Even while actorB holds an active page lease, actorA attempting tabs select gets ACTION_DENIED (never BUSY).
  const bBusyOp = actorB.browser.native({ command: 'wait_for', time: 0.25 });
  await assert.rejects(
    actorA.browser.native({ command: 'tabs', action: 'select', index: indexB }),
    error => error instanceof BrowserError && error.code === 'ACTION_DENIED',
  );
  await bBusyOp;

  assert.equal(actorA.browser.page, actorA.page);
  assert.equal(actorB.browser.page, actorB.page);
  assert.equal(await actorA.page.locator('#owner').textContent(), 'A');
  assert.equal(await actorB.page.locator('#owner').textContent(), 'B');
});

test('shared-context tracks tabs new and popup pages per actor and closes all pool-owned tabs on pool.close()', async t => {
  const server = await httpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'text/html');
    if (url.pathname === '/popup') {
      res.end('<h1>Popup Tab</h1>');
      return;
    }
    res.end(`<h1 id="main">Main</h1><a id="open-popup" href="/popup" target="_blank">Open</a>`);
  });
  t.after(() => server.close());

  const context = await browser.newContext();
  t.after(() => context.close());

  const callerPage = await context.newPage();
  await callerPage.setContent('<p>caller-owned</p>');

  const pool = new ActorSessionPool({
    mode: 'shared-context',
    context,
    actors: { borrowed: callerPage },
  });

  const actorA = await pool.acquire('actorA');
  const actorB = await pool.acquire('actorB');
  await actorA.browser.native({ command: 'navigate', url: server.url });

  // actorA opens a new tab via native tabs new.
  await actorA.browser.native({ command: 'tabs', action: 'new', url: `${server.url}/popup` });
  const newTab = actorA.browser.page;
  assert.notEqual(newTab, actorA.page);
  assert.equal(newTab.isClosed(), false);

  // actorB cannot hijack actorA's newly created tab.
  const newTabIndex = context.pages().indexOf(newTab);
  assert.ok(newTabIndex >= 0);
  await assert.rejects(
    actorB.browser.native({ command: 'tabs', action: 'select', index: newTabIndex }),
    error => error instanceof BrowserError && error.code === 'ACTION_DENIED',
  );

  // actorA can switch back to its own original page.
  const actorAOrigIndex = context.pages().indexOf(actorA.page);
  await actorA.browser.native({ command: 'tabs', action: 'select', index: actorAOrigIndex });
  assert.equal(actorA.browser.page, actorA.page);

  // actorA also opens a popup via target="_blank".
  const [popupPage] = await Promise.all([
    actorA.page.waitForEvent('popup'),
    actorA.browser.native({ command: 'click', target: '#open-popup' }),
  ]);
  assert.equal(popupPage.isClosed(), false);

  // Borrowed actor opening tabs new also tracks and cleans up its pool-owned extra tab on close.
  const borrowed = pool.get('borrowed');
  assert.ok(borrowed);
  await borrowed.browser.native({ command: 'tabs', action: 'new', url: `${server.url}/popup` });
  const borrowedExtra = borrowed.browser.page;
  assert.notEqual(borrowedExtra, callerPage);

  await pool.close();

  // All pool-owned tabs (original dynamic tabs, tabs new tabs, popup) are closed; callerPage remains open.
  assert.equal(actorA.page.isClosed(), true);
  assert.equal(actorB.page.isClosed(), true);
  assert.equal(newTab.isClosed(), true);
  assert.equal(popupPage.isClosed(), true);
  assert.equal(borrowedExtra.isClosed(), true);
  assert.equal(callerPage.isClosed(), false);
  assert.deepEqual(context.pages(), [callerPage]);
});

test('register(), constructor, and acquire() reject closed Pages and closed JevBrowsers', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());

  const closedPage = await context.newPage();
  await closedPage.close();

  const livePage = await context.newPage();
  const closedCore = new JevBrowser({ page: livePage });
  await closedCore.close();

  // Constructor rejects closed Page and closed JevBrowser.
  assert.throws(
    () => new ActorSessionPool({ mode: 'single', page: closedPage }),
    error => error instanceof BrowserError && error.code === 'TAB_CLOSED',
  );
  assert.throws(
    () => new ActorSessionPool({ mode: 'single', browser: closedCore }),
    error => error instanceof BrowserError && error.code === 'CLOSED',
  );

  // register() rejects closed Page and closed JevBrowser.
  const pool = new ActorSessionPool({ mode: 'shared-context', context });
  t.after(() => pool.close());

  assert.throws(
    () => pool.register('deadPage', closedPage),
    error => error instanceof BrowserError && error.code === 'TAB_CLOSED',
  );
  assert.throws(
    () => pool.register('deadCore', closedCore),
    error => error instanceof BrowserError && error.code === 'CLOSED',
  );
  assert.equal(pool.has('deadPage'), false);
  assert.equal(pool.has('deadCore'), false);

  // acquire() rejects a caller-owned JevBrowser that closes after registration.
  const externalCore = new JevBrowser({ page: livePage });
  pool.register('ext', externalCore);
  await externalCore.close();
  await assert.rejects(
    pool.acquire('ext'),
    error => error instanceof BrowserError && error.code === 'CLOSED',
  );
});

test('evict() and replace() clear stale closed-page bindings without actor ID poisoning', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());

  const pool = new ActorSessionPool({ mode: 'shared-context', context });
  t.after(() => pool.close());

  const first = await pool.acquire('worker');
  await first.page.close();

  // acquire() surfaces TAB_CLOSED while binding is stale.
  await assert.rejects(
    pool.acquire('worker'),
    error => error instanceof BrowserError && error.code === 'TAB_CLOSED',
  );

  // evict() clears the stale binding and returns true; repeating returns false.
  assert.equal(await pool.evict('worker'), true);
  assert.equal(await pool.evict('worker'), false);
  assert.equal(pool.has('worker'), false);

  // Actor ID is no longer poisoned: dynamic acquire() allocates a fresh open page.
  const second = await pool.acquire('worker');
  assert.notEqual(second.page, first.page);
  assert.equal(second.page.isClosed(), false);

  // Close second page and rebind via replace() without throwing CONFIG.
  await second.page.close();
  const replacementPage = await context.newPage();
  const replaced = await pool.replace('worker', replacementPage);
  assert.equal(replaced.page, replacementPage);
  assert.equal((await pool.acquire('worker')).page, replacementPage);

  // replace() with a closed target fails without destroying the existing healthy actor.
  const deadPage = await context.newPage();
  await deadPage.close();
  await assert.rejects(
    pool.replace('worker', deadPage),
    error => error instanceof BrowserError && error.code === 'TAB_CLOSED',
  );
  assert.equal((await pool.acquire('worker')).page, replacementPage);

  // Single-page pool supports replace() for defaultActorId and rejects other IDs.
  const singlePage1 = await context.newPage();
  const singlePage2 = await context.newPage();
  const singlePool = new ActorSessionPool({ mode: 'single', page: singlePage1 });
  t.after(() => singlePool.close());
  await singlePage1.close();
  await assert.rejects(
    singlePool.replace('other', singlePage2),
    error => error instanceof BrowserError && error.code === 'CONFIG',
  );
  const reboundSingle = await singlePool.replace(singlePool.defaultActorId, singlePage2);
  assert.equal(reboundSingle.page, singlePage2);
});

test('re-entrant acquire() inside onActorCreated throws CONFIG immediately while external concurrency coalesces', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());

  // 1. Direct re-entrancy: onActorCreated('self') calls pool.acquire('self').
  const directPool = new ActorSessionPool({
    mode: 'shared-context',
    context,
    onActorCreated: async session => {
      await directPool.acquire(session.actorId);
    },
  });
  t.after(() => directPool.close());

  const start = performance.now();
  await assert.rejects(
    directPool.acquire('self'),
    error => error instanceof BrowserError && error.code === 'CONFIG' && /Re-entrant/.test(error.message),
  );
  assert.ok(performance.now() - start < 2000, 're-entrant acquire must fail immediately without hanging');
  assert.equal(directPool.has('self'), false);

  // 2. Mutual re-entrancy: a -> b -> a.
  const mutualPool = new ActorSessionPool({
    mode: 'shared-context',
    context,
    onActorCreated: async session => {
      if (session.actorId === 'a') await mutualPool.acquire('b');
      if (session.actorId === 'b') await mutualPool.acquire('a');
    },
  });
  t.after(() => mutualPool.close());

  await assert.rejects(
    mutualPool.acquire('a'),
    error => error instanceof BrowserError && error.code === 'CONFIG' && /Re-entrant/.test(error.message),
  );
  assert.equal(mutualPool.has('a'), false);
  assert.equal(mutualPool.has('b'), false);

  // 3. External concurrent acquire('shared') still coalesces cleanly.
  let hookCalls = 0;
  const coalescedPool = new ActorSessionPool({
    mode: 'shared-context',
    context,
    onActorCreated: async () => {
      hookCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
    },
  });
  t.after(() => coalescedPool.close());

  const [s1, s2] = await Promise.all([coalescedPool.acquire('shared'), coalescedPool.acquire('shared')]);
  assert.equal(s1, s2);
  assert.equal(hookCalls, 1);
});

test('immutable option snapshots and unified context route deduplication across shared-context, fixed, and isolated-context', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<h1>Policy Check</h1>');
  });
  t.after(() => server.close());

  // 1. Mutating caller actorOptions/browserOptions after construction cannot bypass shared-context policy guards.
  const sharedCtx = await browser.newContext();
  t.after(() => sharedCtx.close());
  const sharedCounts = instrumentRoutes(sharedCtx);

  const mutableActorOptions = { a: {} };
  const mutableBrowserOptions = {
    blockResources: ['image'],
    allowedDomains: ['127.0.0.1'],
    allowUnverifiedRedirects: true,
  };
  const sharedPool = new ActorSessionPool({
    mode: 'shared-context',
    context: sharedCtx,
    browserOptions: mutableBrowserOptions,
    actorOptions: mutableActorOptions,
  });
  mutableActorOptions.a.blockResources = ['script'];
  mutableActorOptions.b = { allowedDomains: ['example.com'] };
  mutableBrowserOptions.blockResources.push('stylesheet');

  const a = await sharedPool.acquire('a');
  const b = await sharedPool.acquire('b');
  const extraSharedPage = await sharedCtx.newPage();
  sharedPool.register('c', extraSharedPage);
  await a.browser.native({ command: 'navigate', url: server.url });
  await b.browser.native({ command: 'navigate', url: server.url });
  assert.equal(sharedCounts.route, 1);
  await sharedPool.close();
  assert.equal(sharedCounts.unroute, 1);

  // 2. Fixed mode deduplicates context.route across constructor + dynamic register() and rejects per-actor overrides.
  const fixedCtx = await browser.newContext();
  t.after(() => fixedCtx.close());
  const fixedCounts = instrumentRoutes(fixedCtx);
  const fp1 = await fixedCtx.newPage();
  const fp2 = await fixedCtx.newPage();

  const fixedPool = new ActorSessionPool({
    mode: 'fixed',
    actors: { first: fp1 },
    browserOptions: { blockResources: ['image'], allowUnverifiedRedirects: true },
  });
  assert.throws(
    () => fixedPool.register('bad', fp2, { blockResources: ['font'] }),
    error => error instanceof BrowserError && error.code === 'CONFIG',
  );
  fixedPool.register('second', fp2);
  await (await fixedPool.acquire('first')).browser.native({ command: 'navigate', url: server.url });
  await (await fixedPool.acquire('second')).browser.native({ command: 'navigate', url: server.url });
  assert.equal(fixedCounts.route, 1);
  await fixedPool.close();
  assert.equal(fixedCounts.unroute, 1);

  // 3. Isolated-context mode deduplicates context.route for initial actors sharing a context + dynamic register().
  const isoSharedCtx = await browser.newContext();
  t.after(() => isoSharedCtx.close());
  const isoCounts = instrumentRoutes(isoSharedCtx);
  const ip1 = await isoSharedCtx.newPage();
  const ip2 = await isoSharedCtx.newPage();
  const ip3 = await isoSharedCtx.newPage();

  const isoPool = new ActorSessionPool({
    mode: 'isolated-context',
    browser,
    actors: { one: ip1, two: ip2 },
    browserOptions: { blockResources: ['image'], allowUnverifiedRedirects: true },
  });
  assert.throws(
    () => isoPool.register('badIso', ip3, { allowedDomains: ['example.com'] }),
    error => error instanceof BrowserError && error.code === 'CONFIG',
  );
  isoPool.register('three', ip3);
  await (await isoPool.acquire('one')).browser.native({ command: 'navigate', url: server.url });
  await (await isoPool.acquire('two')).browser.native({ command: 'navigate', url: server.url });
  await (await isoPool.acquire('three')).browser.native({ command: 'navigate', url: server.url });
  assert.equal(isoCounts.route, 1);
  await isoPool.close();
  assert.equal(isoCounts.unroute, 1);
});
