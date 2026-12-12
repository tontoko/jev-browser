import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { JevBrowser } from '../dist/index.js';
import { routeIdentityKey, sameRouteIdentity } from '../dist/url-identity.js';
import { engine, fixtureBrowser, httpServer } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

test('routeIdentityKey normalizes origin + pathname while ignoring query and hash', () => {
  assert.equal(routeIdentityKey('https://app.example/items?utm=1#top'), 'https://app.example/items');
  assert.equal(
    sameRouteIdentity('https://app.example/items?utm=1#top', 'https://app.example/items?utm=2#bottom'),
    true,
  );
  assert.equal(sameRouteIdentity('https://app.example/items', 'https://app.example/settings'), false);
  assert.equal(sameRouteIdentity('https://a.example/items', 'https://b.example/items'), false);
  assert.equal(sameRouteIdentity('about:blank', 'about:blank#hash'), true);
  assert.equal(sameRouteIdentity('about:blank', 'about:srcdoc'), false);
  assert.equal(sameRouteIdentity('file:///tmp/a.html?x=1', 'file:///tmp/a.html?x=2#h'), true);
  assert.equal(sameRouteIdentity('file:///tmp/a.html', 'file:///tmp/b.html'), false);
  assert.equal(routeIdentityKey('not a valid url?a=1#b'), 'not a valid url');
});

test('SPA replaceState query/hash churn every 5ms does not break snapshot() or act()', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html>
      <main>
        <h1>Dashboard</h1>
        <button id="save" type="button" onclick="window.clicks=(window.clicks||0)+1">Save settings</button>
      </main>
      <script>
        let tick = 0;
        setInterval(() => {
          tick += 1;
          history.replaceState(null, '', '/app?scroll=' + tick + '#section-' + (tick % 3));
        }, 5);
      </script>`);
  });
  const page = await browser.newPage();
  await page.goto(`${server.url}/app?scroll=0`);
  const decider = engine(() => candidate => candidate?.kind === 'click' && candidate.target?.name === 'Save settings');
  const origDecide = decider.decide.bind(decider);
  decider.decide = async (req, opts) => {
    await new Promise(resolve => setTimeout(resolve, 60));
    return origDecide(req, opts);
  };
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
    await server.close();
  });

  const snap = await core.snapshot();
  assert.ok(snap.elements.some(el => el.name === 'Save settings'));

  const result = await core.act('Click Save settings');
  assert.equal(result.status, 'executed');
  assert.equal(await page.evaluate(() => window.clicks), 1);
});

test('SPA pushState pathname churn fails with STALE_SNAPSHOT after 3 bounded-backoff attempts, and pathname change fails act() with STALE_TARGET', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><h1>Home</h1><button type="button" onclick="window.hits=(window.hits||0)+1">Launch</button>');
  });
  const page = await browser.newPage();
  await page.goto(`${server.url}/home`);

  let changes = 0;
  const main = page.mainFrame();
  const bound = (target, key) => {
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const frameProxy = new Proxy(main, {
    get(target, key) {
      if (key !== 'evaluateHandle') return bound(target, key);
      return async (...args) => {
        const handle = await target.evaluateHandle(...args);
        changes += 1;
        await page.evaluate(n => history.pushState({}, '', `/route-${n}`), changes);
        return handle;
      };
    },
  });
  const pageProxy = new Proxy(page, {
    get(target, key) {
      return key === 'frames' ? () => target.frames().map(f => (f === main ? frameProxy : f)) : bound(target, key);
    },
  });

  const churnCore = new JevBrowser({ page: pageProxy, engine: { decide() { throw new Error('unused'); } } });
  const started = performance.now();
  await assert.rejects(churnCore.snapshot(), { code: 'STALE_SNAPSHOT' });
  assert.equal(changes, 3);
  assert.ok(performance.now() - started >= 100, 'loaded-document retries must apply bounded backoff instead of 0ms spin');
  await churnCore.close();

  const actCore = new JevBrowser({
    page,
    engine: engine(() => candidate => candidate?.kind === 'click' && candidate.target?.name === 'Launch'),
  });
  t.after(async () => {
    await actCore.close();
    await page.close();
    await server.close();
  });

  const plan = await actCore.observe('Click Launch');
  await page.evaluate(() => history.pushState({}, '', '/other-route'));
  await assert.rejects(actCore.act(plan), { code: 'STALE_TARGET' });
  assert.equal(await page.evaluate(() => window.hits || 0), 0);
});

test('SPA async route hydration with persistent nav waits for aria-busy skeleton to clear before calling decide()', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html>
      <nav aria-label="Main">
        <button id="nav-home" type="button">Home</button>
        <button id="nav-settings" type="button">Settings</button>
      </nav>
      <main id="view"><h1>Home View</h1></main>
      <script>
        document.getElementById('nav-settings').addEventListener('click', () => {
          history.pushState({}, '', '/settings');
          const view = document.getElementById('view');
          view.setAttribute('aria-busy', 'true');
          view.innerHTML = '<p id="skeleton">Loading settings skeleton...</p>';
          setTimeout(() => {
            view.removeAttribute('aria-busy');
            view.innerHTML = '<h1>Settings</h1><button id="enable" type="button">Enable notifications</button>';
            document.getElementById('enable').addEventListener('click', () => {
              window.enabled = true;
              view.innerHTML = '<h1>Settings</h1><p role="status">Notifications enabled</p>';
            });
          }, 250);
        });
      </script>`);
  });
  const page = await browser.newPage();
  await page.goto(`${server.url}/home`);

  const decider = engine((_q, req, name) => {
    if (name.startsWith('effect_')) {
      const actionId = name.slice('effect_'.length);
      const chosen = req.questions.action?.criteria?.[actionId];
      return chosen?.target?.name === 'Enable notifications' ? 'commit' : 'advance';
    }
    if (name === 'action') {
      const hasEnable = req.state.page.elements.some(el => el.name === 'Enable notifications');
      const targetName = hasEnable ? 'Enable notifications' : 'Settings';
      return candidate => candidate?.kind === 'click' && candidate.target?.name === targetName;
    }
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
    await server.close();
  });

  const result = await core.run('Open Settings and enable notifications.', {
    settleTimeoutMs: 1_500,
    until: p => p.evaluate(() => window.enabled === true),
  });

  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(await page.evaluate(() => window.enabled), true);
  const skeletonRequests = decider.requests.filter(req =>
    req.state?.page?.texts?.some(text => text.text.includes('Loading settings skeleton')),
  );
  assert.equal(skeletonRequests.length, 0, 'runner must not send aria-busy skeleton snapshots to decide()');
});

test('SPA with permanently stuck aria-busy="true" does not hang and proceeds after bounded settle window', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html>
      <div aria-busy="true">Permanent spinner</div>
      <nav><button id="step1" type="button">Next</button></nav>
      <main id="out"></main>
      <script>
        document.getElementById('step1').addEventListener('click', () => {
          document.getElementById('out').innerHTML = '<button id="finish" type="button">Finish</button>';
          document.getElementById('finish').addEventListener('click', () => {
            window.finished = true;
          });
        });
      </script>`);
  });
  const page = await browser.newPage();
  await page.goto(`${server.url}/stuck`);

  const decider = engine((_q, req, name) => {
    if (name.startsWith('effect_')) {
      const actionId = name.slice('effect_'.length);
      const chosen = req.questions.action?.criteria?.[actionId];
      return chosen?.target?.name === 'Finish' ? 'commit' : 'advance';
    }
    if (name === 'action') {
      const hasFinish = req.state.page.elements.some(el => el.name === 'Finish');
      const targetName = hasFinish ? 'Finish' : 'Next';
      return candidate => candidate?.kind === 'click' && candidate.target?.name === targetName;
    }
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
    await server.close();
  });

  const started = performance.now();
  const result = await core.run('Click Next and then Finish.', {
    settleTimeoutMs: 250,
    timeoutMs: 8_000,
    until: p => p.evaluate(() => window.finished === true),
  });
  const elapsed = performance.now() - started;
  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(await page.evaluate(() => window.finished), true);
  assert.ok(elapsed < 4_000, `stuck aria-busy run took too long: ${Math.round(elapsed)}ms`);
});

test('SPA delaying loading state by 40ms after commit click does not trigger false-positive until on pre-transition DOM', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html>
      <main id="panel" data-ready="true" data-version="1">
        <h1>Report v1</h1>
        <button id="refresh" type="button">Refresh report</button>
      </main>
      <script>
        document.getElementById('refresh').addEventListener('click', () => {
          setTimeout(() => {
            const panel = document.getElementById('panel');
            panel.setAttribute('aria-busy', 'true');
            panel.dataset.ready = 'false';
            panel.innerHTML = '<p>Loading report v2...</p>';
            setTimeout(() => {
              panel.removeAttribute('aria-busy');
              panel.dataset.ready = 'true';
              panel.dataset.version = '2';
              panel.innerHTML = '<h1>Report v2</h1><p role="status">Loaded</p>';
            }, 180);
          }, 40);
        });
      </script>`);
  });
  const page = await browser.newPage();
  await page.goto(`${server.url}/report`);

  const decider = engine((_q, _req, name) => {
    if (name.startsWith('effect_')) return 'commit';
    if (name === 'action') return candidate => candidate?.kind === 'click' && candidate.target?.name === 'Refresh report';
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
    await server.close();
  });

  let untilCallsAfterClick = 0;
  const result = await core.run('Refresh the report.', {
    settleTimeoutMs: 1_500,
    until: async p => {
      const state = await p.evaluate(() => {
        const panel = document.getElementById('panel');
        return {
          busy: Boolean(document.querySelector('[aria-busy="true"]')),
          ready: panel?.dataset.ready === 'true',
          version: panel?.dataset.version,
        };
      });
      // Notice: this predicate would falsely return true on pre-transition DOM (v1) if evaluated at t=0ms!
      // Require at least one action step first via caller's own state check after click:
      if (decider.requests.length === 0) return false;
      untilCallsAfterClick += 1;
      return !state.busy && state.ready;
    },
  });

  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.ok(untilCallsAfterClick >= 1);
  assert.equal(
    await page.evaluate(() => document.getElementById('panel')?.dataset.version),
    '2',
    'options.until must evaluate on post-transition DOM (v2), not stale pre-transition DOM (v1)',
  );
});

test('SPA delaying loading state by 40ms after advance click defers until evaluation until post-transition DOM settles', async t => {
  const server = await httpServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html>
      <main id="panel" data-ready="true" data-version="1">
        <h1>Tab 1</h1>
        <button id="next-tab" type="button">Next tab</button>
      </main>
      <script>
        document.getElementById('next-tab').addEventListener('click', () => {
          setTimeout(() => {
            const panel = document.getElementById('panel');
            panel.setAttribute('aria-busy', 'true');
            panel.dataset.ready = 'false';
            panel.innerHTML = '<p>Loading tab 2...</p>';
            setTimeout(() => {
              panel.removeAttribute('aria-busy');
              panel.dataset.ready = 'true';
              panel.dataset.version = '2';
              panel.innerHTML = '<h1>Tab 2</h1>';
            }, 180);
          }, 40);
        });
      </script>`);
  });
  const page = await browser.newPage();
  await page.goto(`${server.url}/tabs`);

  const decider = engine((_q, _req, name) => {
    if (name.startsWith('effect_')) return 'advance';
    if (name === 'action') return candidate => candidate?.kind === 'click' && candidate.target?.name === 'Next tab';
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
    await server.close();
  });

  const result = await core.run('Switch to the next tab.', {
    settleTimeoutMs: 1_500,
    until: async p => {
      if (decider.requests.length === 0) return false;
      return p.evaluate(() => {
        const panel = document.getElementById('panel');
        return !document.querySelector('[aria-busy="true"]') && panel?.dataset.ready === 'true';
      });
    },
  });

  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(
    await page.evaluate(() => document.getElementById('panel')?.dataset.version),
    '2',
    'post-advance options.until must evaluate on post-transition DOM (v2)',
  );
});
