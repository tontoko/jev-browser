import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ActorSessionPool, BrowserError, DEFAULT_ACTOR_ID, JevBrowser } from '../dist/index.js';
import { fixtureBrowser, httpServer, select } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

function parseCookieHeader(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key) cookies[key] = rest.join('=');
  }
  return cookies;
}

test('isolated-context trace replays admin and viewer with distinct cookies, DOM state, and no BUSY collisions', async t => {
  const server = await httpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/login') {
      const role = url.searchParams.get('role') ?? 'guest';
      res.setHeader('set-cookie', `session_role=${role}; Path=/`);
      res.setHeader('content-type', 'text/html');
      res.end(`<main><h1 id="role">${role}</h1><button id="act" onclick="document.querySelector('#status').textContent='${role}:clicked'">Act</button><p id="status">idle</p></main>`);
      return;
    }
    const cookies = parseCookieHeader(req.headers.cookie);
    const role = cookies.session_role ?? 'anonymous';
    res.setHeader('content-type', 'text/html');
    res.end(`<main><h1 id="role">${role}</h1><p id="status">loaded:${role}</p></main>`);
  });
  t.after(() => server.close());

  const pool = new ActorSessionPool({
    mode: 'isolated-context',
    browser,
  });
  t.after(() => pool.close());

  const trace = {
    init: { admin: 'logged-out', viewer: 'logged-out' },
    steps: [
      { action: 'login', kind: 'action', actor: 'admin', param: { role: 'admin' } },
      { action: 'login', kind: 'action', actor: 'viewer', param: { role: 'viewer' } },
      { action: 'trigger', kind: 'action', actor: 'admin' },
      { action: 'trigger', kind: 'action', actor: 'viewer' },
      { action: 'reload_dashboard', kind: 'environment', param: { actor: 'admin' } },
      { action: 'reload_dashboard', kind: 'environment', param: { actor: 'viewer' } },
    ],
  };

  const outcomes = await pool.replayTrace(trace, async ({ step, session }) => {
    if (step.action === 'login') {
      const role = step.param.role;
      await session.browser.native({ command: 'navigate', url: `${server.url}/login?role=${role}` });
      await session.browser.native({ command: 'assert', target: '#role', property: 'text', expected: role });
      return role;
    }
    if (step.action === 'trigger') {
      await session.browser.native({ command: 'click', target: '#act' });
      const text = await session.page.locator('#status').textContent();
      return text;
    }
    if (step.action === 'reload_dashboard') {
      await session.browser.native({ command: 'navigate', url: `${server.url}/dashboard` });
      return session.page.locator('#status').textContent();
    }
    throw new Error(`Unexpected action: ${step.action}`);
  });

  assert.deepEqual(
    outcomes.map(o => [o.actorId, o.action, o.result]),
    [
      ['admin', 'login', 'admin'],
      ['viewer', 'login', 'viewer'],
      ['admin', 'trigger', 'admin:clicked'],
      ['viewer', 'trigger', 'viewer:clicked'],
      ['admin', 'reload_dashboard', 'loaded:admin'],
      ['viewer', 'reload_dashboard', 'loaded:viewer'],
    ],
  );

  const adminSession = pool.get('admin');
  const viewerSession = pool.get('viewer');
  assert.ok(adminSession && viewerSession);
  assert.notEqual(adminSession.context, viewerSession.context);
  assert.notEqual(adminSession.page, viewerSession.page);

  const adminCookies = await adminSession.context.cookies();
  const viewerCookies = await viewerSession.context.cookies();
  assert.equal(adminCookies.find(c => c.name === 'session_role')?.value, 'admin');
  assert.equal(viewerCookies.find(c => c.name === 'session_role')?.value, 'viewer');

  // Concurrent operations across distinct actors must never collide with BUSY on pageLeases.
  const [adminSnap, viewerSnap] = await Promise.all([
    pool.runAs('admin', s => s.browser.snapshot()),
    pool.runAs('viewer', s => s.browser.snapshot()),
  ]);
  assert.ok(adminSnap.texts.some(entry => entry.text.includes('loaded:admin')));
  assert.ok(viewerSnap.texts.some(entry => entry.text.includes('loaded:viewer')));
});

test('shared-context two-tab trace shares storage and survives unrelated tab open/close without disrupting actor routing', async t => {
  const server = await httpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const tab = url.searchParams.get('tab') ?? 'unknown';
    res.setHeader('content-type', 'text/html');
    res.end(`
      <main>
        <h1 id="tab">${tab}</h1>
        <input id="note" />
        <button id="save" onclick="localStorage.setItem('shared_note', document.querySelector('#note').value)">Save</button>
        <button id="read" onclick="document.querySelector('#out').textContent = localStorage.getItem('shared_note') || ''">Read</button>
        <p id="out"></p>
      </main>
    `);
  });
  t.after(() => server.close());

  const context = await browser.newContext();
  t.after(() => context.close());

  const pool = new ActorSessionPool({
    mode: 'shared-context',
    context,
  });
  t.after(() => pool.close());

  // Open an unrelated decoy tab before any actor is allocated.
  const decoy1 = await context.newPage();
  await decoy1.setContent('<p>decoy-1</p>');

  const tabA = await pool.acquire('tabA');
  await tabA.browser.native({ command: 'navigate', url: `${server.url}/?tab=A` });

  // Open and close another unrelated tab between actor allocations.
  const decoy2 = await context.newPage();
  await decoy2.setContent('<p>decoy-2</p>');

  const tabB = await pool.acquire('tabB');
  await tabB.browser.native({ command: 'navigate', url: `${server.url}/?tab=B` });

  // Close decoy1 (index 0 in context.pages()), shifting all numeric indices.
  await decoy1.close();

  const trace = {
    init: { note: '' },
    steps: [
      { action: 'write', kind: 'action', actor: 'tabA', param: { value: 'hello-from-A' } },
      { action: 'read', kind: 'action', actor: 'tabB' },
    ],
  };

  const outcomes = await pool.replayTrace(trace, async ({ step, session }) => {
    if (step.action === 'write') {
      await session.browser.native({ command: 'type', target: '#note', text: step.param.value });
      await session.browser.native({ command: 'click', target: '#save' });
      return session.page.locator('#tab').textContent();
    }
    await session.browser.native({ command: 'click', target: '#read' });
    await session.browser.native({ command: 'assert', target: '#out', property: 'text', expected: 'hello-from-A' });
    return session.page.locator('#out').textContent();
  });

  assert.deepEqual(
    outcomes.map(o => [o.actorId, o.result]),
    [
      ['tabA', 'A'],
      ['tabB', 'hello-from-A'],
    ],
  );

  // Close decoy2 and verify both actors still resolve to their exact Page references.
  await decoy2.close();
  assert.equal((await pool.acquire('tabA')).page, tabA.page);
  assert.equal((await pool.acquire('tabB')).page, tabB.page);

  // Concurrent operations on shared-context tabs never throw BUSY.
  const [textA, textB] = await Promise.all([
    pool.runAs('tabA', s => s.browser.native({ command: 'assert', target: '#tab', property: 'text', expected: 'A' })),
    pool.runAs('tabB', s => s.browser.native({ command: 'assert', target: '#tab', property: 'text', expected: 'B' })),
  ]);
  assert.equal(textA.status, 'complete');
  assert.equal(textB.status, 'complete');
});

test('duplicate Page registration fails fast with BrowserError(CONFIG) and fixed/single maps reject unknown actors', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page1 = await context.newPage();
  const page2 = await context.newPage();

  // Duplicate raw Page in constructor.
  assert.throws(
    () => new ActorSessionPool({ mode: 'fixed', actors: { alpha: page1, beta: page1 } }),
    error => error instanceof BrowserError && error.code === 'CONFIG' && /Duplicate Page/.test(error.message),
  );

  // Duplicate Page when one actor is wrapped in a JevBrowser.
  const wrapped = new JevBrowser({ page: page1 });
  t.after(() => wrapped.close());
  assert.throws(
    () => new ActorSessionPool({ mode: 'fixed', actors: { alpha: wrapped, beta: page1 } }),
    error => error instanceof BrowserError && error.code === 'CONFIG' && /Duplicate Page/.test(error.message),
  );

  // Duplicate Page via register() after construction.
  const sharedPool = new ActorSessionPool({ mode: 'shared-context', context, actors: { first: page1 } });
  t.after(() => sharedPool.close());
  assert.throws(
    () => sharedPool.register('second', page1),
    error => error instanceof BrowserError && error.code === 'CONFIG' && /Duplicate Page/.test(error.message),
  );
  // Registering a distinct Page succeeds.
  const second = sharedPool.register('second', page2);
  assert.equal(second.page, page2);

  // Fixed pool reports a clear error for unallocated actor IDs.
  const fixedPool = new ActorSessionPool({ mode: 'fixed', actors: { only: page1 } });
  t.after(() => fixedPool.close());
  await assert.rejects(
    fixedPool.acquire('missing'),
    error => error instanceof BrowserError && error.code === 'CONFIG' && /missing/.test(error.message),
  );
});

test('pool.close() and asyncDispose close pool-owned tabs and contexts while leaving caller-borrowed pages open', async t => {
  const callerContext = await browser.newContext();
  t.after(() => callerContext.close());
  const borrowedPage = await callerContext.newPage();
  await borrowedPage.setContent('<h1>Borrowed</h1>');

  // 1. Isolated-context pool with one borrowed actor and one dynamically created owned actor.
  const isolatedPool = new ActorSessionPool({
    mode: 'isolated-context',
    browser,
    actors: { borrowed: borrowedPage },
  });
  const ownedSession = await isolatedPool.acquire('owned');
  assert.equal(ownedSession.owned.browser, true);
  assert.equal(ownedSession.owned.page, true);
  assert.equal(ownedSession.owned.context, true);
  assert.equal(isolatedPool.get('borrowed')?.owned.page, false);

  await isolatedPool.close();
  assert.equal(isolatedPool.isClosed, true);
  assert.equal(ownedSession.browser.isClosed, true);
  assert.equal(ownedSession.page.isClosed(), true);
  assert.equal(borrowedPage.isClosed(), false);
  assert.equal(await borrowedPage.locator('h1').textContent(), 'Borrowed');

  // 2. Shared-context pool with one borrowed page and one pool-created tab, cleaned up via Symbol.asyncDispose.
  const sharedPool = new ActorSessionPool({
    mode: 'shared-context',
    context: callerContext,
    actors: { borrowed: borrowedPage },
  });
  const dynamicSession = await sharedPool.acquire('dynamicTab');
  const dynamicTab = dynamicSession.page;
  assert.equal(dynamicSession.owned.page, true);
  assert.equal(dynamicSession.owned.context, false);
  await sharedPool[Symbol.asyncDispose]();
  assert.equal(sharedPool.isClosed, true);
  assert.equal(dynamicTab.isClosed(), true);
  assert.equal(borrowedPage.isClosed(), false);

  // 3. Single-page pool with caller-borrowed JevBrowser leaves both JevBrowser and Page open.
  const callerCore = new JevBrowser({ page: borrowedPage });
  t.after(() => callerCore.close());
  const singlePool = new ActorSessionPool({ mode: 'single', browser: callerCore });
  await singlePool.close();
  assert.equal(callerCore.isClosed, false);
  assert.equal(borrowedPage.isClosed(), false);
});

test('single-page trace executes through default actor binding without opening additional tabs', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.setContent('<h1>Start</h1><button onclick="document.querySelector(\'h1\').textContent=\'Done\'">Finish</button>');

  assert.equal(context.pages().length, 1);

  const pool = new ActorSessionPool({ mode: 'single', page });
  const trace = {
    init: { heading: 'Start' },
    steps: [
      { action: 'click_finish', kind: 'action' },
      { action: 'verify_done', kind: 'action' },
    ],
  };

  const outcomes = await pool.replayTrace(trace, async ({ step, actorId, session }) => {
    assert.equal(actorId, DEFAULT_ACTOR_ID);
    assert.equal(session.page, page);
    if (step.action === 'click_finish') {
      await session.browser.native({ command: 'click', target: 'button' });
      return 'clicked';
    }
    await session.browser.native({ command: 'assert', target: 'h1', property: 'text', expected: 'Done' });
    return 'verified';
  });

  assert.equal(outcomes.length, 2);
  assert.equal(context.pages().length, 1);
  await assert.rejects(
    pool.acquire('secondActor'),
    error => error instanceof BrowserError && error.code === 'CONFIG',
  );

  await pool.close();
  assert.equal(page.isClosed(), false);
  assert.equal(await page.locator('h1').textContent(), 'Done');
});

test('shared-context installs network policies once at context level and cleans up once on close', async t => {
  const server = await httpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/img.png') {
      res.setHeader('content-type', 'image/png');
      res.end(Buffer.from('fake-png'));
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<h1>Policy Page</h1><img id="pic" src="/img.png" />');
  });
  t.after(() => server.close());

  const context = await browser.newContext();
  t.after(() => context.close());

  let routeInstallCount = 0;
  let unrouteCount = 0;
  const origRoute = context.route.bind(context);
  const origUnroute = context.unroute.bind(context);
  context.route = (...args) => {
    routeInstallCount += 1;
    return origRoute(...args);
  };
  context.unroute = (...args) => {
    unrouteCount += 1;
    return origUnroute(...args);
  };

  // Per-actor network policy overrides must be rejected in shared-context mode.
  assert.throws(
    () =>
      new ActorSessionPool({
        mode: 'shared-context',
        context,
        actorOptions: { tabA: { blockResources: ['image'] } },
      }),
    error => error instanceof BrowserError && error.code === 'CONFIG',
  );

  const pool = new ActorSessionPool({
    mode: 'shared-context',
    context,
    browserOptions: {
      blockResources: ['image'],
      allowedDomains: ['127.0.0.1'],
      allowUnverifiedRedirects: true,
    },
  });

  const [a, b, c] = await Promise.all([pool.acquire('a'), pool.acquire('b'), pool.acquire('c')]);
  await a.browser.native({ command: 'navigate', url: server.url });
  await b.browser.native({ command: 'navigate', url: server.url });
  await c.browser.native({ command: 'navigate', url: server.url });

  // Exactly one context-wide route handler was installed across all 3 actors.
  assert.equal(routeInstallCount, 1);

  // Disallowed domain navigation is still blocked on every actor.
  await assert.rejects(
    b.browser.native({ command: 'navigate', url: 'https://example.invalid/' }),
    error => error instanceof BrowserError && error.code === 'ACTION_DENIED',
  );

  await pool.close();
  assert.equal(unrouteCount, 1);
});

test('per-actor snapshotCapture, pending plans, and previousSnapshot survive interleaved actor steps', async t => {
  const engine = select(candidate => candidate.kind === 'click' && candidate.target?.name === 'Confirm');
  const pool = new ActorSessionPool({
    mode: 'isolated-context',
    browser,
    browserOptions: { engine },
  });
  t.after(() => pool.close());

  const actorA = await pool.acquire('actorA');
  const actorB = await pool.acquire('actorB');

  await actorA.page.setContent('<h1 id="title">A-0</h1><button onclick="document.querySelector(\'#title\').textContent=\'A-1\'">Confirm</button>');
  await actorB.page.setContent('<h1 id="title">B-0</h1><button onclick="document.querySelector(\'#title\').textContent=\'B-1\'">Confirm</button>');

  // Interleave snapshots and verify each actor's snapshotCapture ref remains valid.
  const snapA = await actorA.browser.snapshot();
  const snapB = await actorB.browser.snapshot();
  const btnA = snapA.elements.find(el => el.name === 'Confirm');
  const btnB = snapB.elements.find(el => el.name === 'Confirm');
  assert.ok(btnA && btnB);

  // Interleave pending observe() plan on actorA while actorB executes a click with its own snapshot ref.
  const planA = await actorA.browser.observe('Click Confirm');
  await actorB.browser.native({ command: 'click', ref: btnB.id });
  assert.equal(await actorB.page.locator('#title').textContent(), 'B-1');

  // actorA's pending plan must still execute cleanly without being invalidated by actorB.
  await actorA.browser.act(planA);
  assert.equal(await actorA.page.locator('#title').textContent(), 'A-1');

  // Both actors' previousSnapshot diffs remain independent and intact.
  const [diffA, diffB] = await Promise.all([
    actorA.browser.snapshotDiff(),
    actorB.browser.snapshotDiff(),
  ]);
  assert.ok(diffA.removedTexts.some(t => t.text === 'A-0'));
  assert.ok(diffA.addedTexts.some(t => t.text === 'A-1'));
  assert.ok(diffB.removedTexts.some(t => t.text === 'B-0'));
  assert.ok(diffB.addedTexts.some(t => t.text === 'B-1'));
});

test('pool.close() closes owned contexts concurrently, swallows close errors, and preserves borrowed resources', async t => {
  const borrowedContext = await browser.newContext();
  t.after(() => borrowedContext.close());
  const borrowedPage = await borrowedContext.newPage();
  const borrowedBrowserPage = await borrowedContext.newPage();
  const borrowedCore = new JevBrowser({ page: borrowedBrowserPage });
  t.after(() => borrowedCore.close());

  const pool = new ActorSessionPool({
    mode: 'isolated-context',
    browser,
    actors: { borrowedPage, borrowedCore },
  });
  const [a, b, c] = await Promise.all([pool.acquire('a'), pool.acquire('b'), pool.acquire('c')]);

  let inFlight = 0;
  let maxInFlight = 0;
  let started = 0;
  let releaseBarrier;
  const barrier = new Promise(resolve => {
    releaseBarrier = resolve;
  });

  for (const session of [a, b]) {
    const origClose = session.context.close.bind(session.context);
    session.context.close = async (...args) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started += 1;
      if (started >= 2) releaseBarrier();
      await Promise.race([
        barrier,
        new Promise(resolve => setTimeout(resolve, 1000)),
      ]);
      try {
        return await origClose(...args);
      } finally {
        inFlight -= 1;
      }
    };
  }

  // Simulate rejecting browser.close and context.close on actor c while still releasing its underlying context.
  const origBrowserCloseC = c.browser.close.bind(c.browser);
  const origContextCloseC = c.context.close.bind(c.context);
  c.browser.close = async () => {
    await origBrowserCloseC();
    throw new Error('synthetic browser close failure');
  };
  c.context.close = async (...args) => {
    await origContextCloseC(...args);
    throw new Error('synthetic context close failure');
  };

  await Promise.all([pool.close(), pool.close()]);
  assert.equal(pool.isClosed, true);
  assert.ok(maxInFlight >= 2, `Expected concurrent context close (maxInFlight=${maxInFlight})`);
  assert.equal(a.page.isClosed(), true);
  assert.equal(b.page.isClosed(), true);
  assert.equal(c.page.isClosed(), true);
  assert.equal(borrowedPage.isClosed(), false);
  assert.equal(borrowedBrowserPage.isClosed(), false);
  assert.equal(borrowedCore.isClosed, false);
});

