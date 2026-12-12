import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { JevBrowser, MemoryTrajectoryStore, exportPlaywrightCode, extractTrajectory } from '../dist/index.js';
import { fixtureBrowser, engine, select } from './helpers.mjs';

let browser;
before(async () => { browser = await fixtureBrowser(); });
after(async () => { await browser?.close(); });

async function fixture(t, html, decider = engine(() => '__none__'), extraOptions = {}) {
  const page = await browser.newPage();
  await page.setViewportSize({ width: 900, height: 600 });
  await page.setContent(html);
  const core = new JevBrowser({ page, engine: decider, ...extraOptions });
  t.after(async () => { await core.close(); await page.close(); });
  return { page, core, decider };
}

const lazyFeedScript = `
<script>
  const feed = document.getElementById('feed');
  const sentinel = document.getElementById('sentinel');
  let batch = 1;
  const io = new IntersectionObserver(entries => {
    if (!entries.some(e => e.isIntersecting) || batch >= 2) return;
    batch++;
    for (let i = 1; i <= 5; i++) {
      const item = document.createElement('div');
      item.className = 'item lazy';
      item.textContent = 'Loaded item ' + i;
      feed.insertBefore(item, sentinel);
    }
    feed.dataset.loaded = 'true';
  }, { root: feed, threshold: 0.1 });
  io.observe(sentinel);
</script>`;

function feedItems(count = 12) {
  return Array.from({ length: count }, (_, i) => `<div class="item" style="height:40px">Feed row ${i + 1}</div>`).join('');
}

test('Case A: 100vh overflow:hidden app shell detects #feed, scrolls it, and triggers IntersectionObserver', async t => {
  const html = `
    <style>html,body{margin:0;height:100vh;overflow:hidden;}#feed{height:240px;overflow-y:auto;border:1px solid #ccc;}</style>
    <main>
      <div id="feed" role="region" aria-label="Activity Feed">
        ${feedItems(12)}
        <div id="sentinel" style="height:20px">End sentinel</div>
      </div>
    </main>
    ${lazyFeedScript}`;

  for (const useScope of [false, true]) {
    const decider = select(c => c.kind === 'scroll' && c.direction === 'down');
    const { page, core } = await fixture(t, html, decider);
    const scopeOpts = useScope ? { scope: '#feed' } : {};
    const snap = await core.snapshot(scopeOpts);
    assert.ok(snap.scroll.maxY > 0, `expected non-zero Snapshot.scroll.maxY (useScope=${useScope})`);
    assert.ok(snap.scrollContainers?.length === 1, `expected 1 scroll container (useScope=${useScope})`);
    assert.equal(snap.scrollContainers[0].name, 'Activity Feed');
    assert.equal(snap.scrollContainers[0].y, 0);
    assert.ok(snap.scrollContainers[0].maxY > 0);

    const first = await core.act('Scroll down to load more items', scopeOpts);
    assert.equal(first.status, 'executed');
    assert.ok(first.plan.action.target?.id, 'expected targeted scroll action');
    const afterFirst = await page.locator('#feed').evaluate(el => el.scrollTop);
    assert.ok(afterFirst > 0, 'expected #feed.scrollTop to advance');

    // Scroll again to reach the sentinel and trigger IntersectionObserver.
    await core.act('Scroll down to load more items', scopeOpts);
    await page.waitForFunction(() => document.getElementById('feed')?.dataset.loaded === 'true', undefined, { timeout: 3000 });
    const lazyCount = await page.locator('#feed .lazy').count();
    assert.equal(lazyCount, 5);

    // Verify scrolling back up works on the container too.
    const upDecider = select(c => c.kind === 'scroll' && c.direction === 'up' && c.target?.name === 'Activity Feed');
    const upCore = new JevBrowser({ page, engine: upDecider });
    t.after(() => upCore.close());
    const beforeUp = await page.locator('#feed').evaluate(el => el.scrollTop);
    await upCore.act('Scroll up in the feed', scopeOpts);
    const afterUp = await page.locator('#feed').evaluate(el => el.scrollTop);
    assert.ok(afterUp < beforeUp, `expected scrollTop to decrease (${afterUp} < ${beforeUp})`);
  }
});

test('Case B: scrollable window with scoped #feed scrolls #feed only, passes ref/frame to allowCommand, and keeps window.scrollY === 0', async t => {
  const html = `
    <style>body{margin:0;height:3000px;}#feed{height:240px;overflow-y:auto;border:1px solid #ccc;}</style>
    <div id="feed" role="region" aria-label="Updates Feed">
      ${feedItems(12)}
      <div id="sentinel" style="height:20px">End sentinel</div>
    </div>
    ${lazyFeedScript}`;

  const commands = [];
  const decider = select(c => c.kind === 'scroll' && c.direction === 'down');
  const { page, core } = await fixture(t, html, decider, {
    allowCommand: command => { commands.push(command); return true; },
  });

  const snap = await core.snapshot({ scope: '#feed' });
  assert.equal(snap.scrollContainers?.length, 1);
  assert.equal(snap.scroll.height, snap.scrollContainers[0].height);
  assert.equal(snap.scroll.maxY, snap.scrollContainers[0].maxY);

  await core.act('Scroll down inside the feed', { scope: '#feed' });
  await core.act('Scroll down inside the feed', { scope: '#feed' });
  await page.waitForFunction(() => document.getElementById('feed')?.dataset.loaded === 'true', undefined, { timeout: 3000 });

  const state = await page.evaluate(() => ({
    windowY: window.scrollY,
    feedTop: document.getElementById('feed').scrollTop,
    lazy: document.querySelectorAll('#feed .lazy').length,
  }));
  assert.equal(state.windowY, 0);
  assert.ok(state.feedTop > 0);
  assert.equal(state.lazy, 5);

  // Scoped actionCandidates must not offer untargeted window scroll.
  const firstCriteria = Object.values(decider.requests[0].questions.action.criteria).filter(c => typeof c === 'object');
  assert.ok(firstCriteria.every(c => c.kind !== 'scroll' || Boolean(c.target)), 'scoped scroll must not offer untargeted window scroll');

  // allowCommand received container ref and frame.
  assert.ok(commands.length >= 1);
  assert.equal(commands[0].command, 'mouse');
  assert.equal(commands[0].action, 'wheel');
  assert.match(commands[0].ref, /^r[0-9a-f]+_s0_0$/);
  assert.equal(commands[0].frame, 0);
});

test('multi-pane unscoped dashboard offers grounded scroll candidates for both panes and scrolls only the chosen pane', async t => {
  const html = `
    <style>
      html,body{margin:0;height:100vh;overflow:hidden;display:flex;gap:12px;}
      .pane{width:300px;height:250px;overflow-y:auto;border:1px solid #ccc;}
    </style>
    <aside id="sidebar" class="pane" aria-label="Navigation Sidebar">
      <div style="height:1200px">Sidebar links and filters</div>
    </aside>
    <section id="notifications" class="pane" aria-label="Notifications Panel">
      <div style="height:1200px">Unread alerts and mentions</div>
    </section>`;

  const decider = select(c => c.kind === 'scroll' && c.direction === 'down' && c.target?.name === 'Notifications Panel');
  const { page, core } = await fixture(t, html, decider);
  const res = await core.act('Scroll the notifications panel down');
  assert.equal(res.status, 'executed');

  const scrollCriteria = Object.values(decider.requests[0].questions.action.criteria).filter(
    c => typeof c === 'object' && c.kind === 'scroll',
  );
  const names = scrollCriteria.map(c => c.target?.name).sort();
  assert.deepEqual(names, ['Navigation Sidebar', 'Notifications Panel']);

  const positions = await page.evaluate(() => ({
    sidebar: document.getElementById('sidebar').scrollTop,
    notifications: document.getElementById('notifications').scrollTop,
  }));
  assert.equal(positions.sidebar, 0);
  assert.ok(positions.notifications > 0);
});

test('detects and scrolls containers inside open shadow DOM and iframes', async t => {
  const html = `
    <style>html,body{margin:0;height:100vh;overflow:hidden;}</style>
    <div id="host"></div>
    <iframe id="child" style="width:320px;height:220px;border:1px solid #ccc" srcdoc='
      <style>html,body{margin:0;height:100%;overflow:hidden;}#if-feed{height:180px;overflow-y:auto;}</style>
      <div id="if-feed" role="region" aria-label="Iframe Feed"><div style="height:1000px">Iframe items</div></div>
    '></iframe>
    <script>
      const root = document.getElementById('host').attachShadow({ mode: 'open' });
      root.innerHTML = '<div id="sh-feed" role="region" aria-label="Shadow Feed" style="height:180px;width:300px;overflow-y:auto"><div style="height:1000px">Shadow items</div></div>';
    </script>`;

  const shadowCommands = [];
  const shadowDecider = select(c => c.kind === 'scroll' && c.direction === 'down' && c.target?.name === 'Shadow Feed');
  const { page, core } = await fixture(t, html, shadowDecider, {
    allowCommand: command => { shadowCommands.push(command); return true; },
  });
  await core.act('Scroll shadow feed down');
  const shadowTop = await page.evaluate(() => document.getElementById('host').shadowRoot.getElementById('sh-feed').scrollTop);
  assert.ok(shadowTop > 0, 'expected shadow container to scroll');

  const iframeCommands = [];
  const iframeDecider = select(c => c.kind === 'scroll' && c.direction === 'down' && c.target?.name === 'Iframe Feed');
  const iframeCore = new JevBrowser({
    page,
    engine: iframeDecider,
    allowCommand: command => { iframeCommands.push(command); return true; },
  });
  t.after(() => iframeCore.close());
  await iframeCore.act('Scroll iframe feed down');
  const iframeTop = await page.frameLocator('#child').locator('#if-feed').evaluate(el => el.scrollTop);
  assert.ok(iframeTop > 0, 'expected iframe container to scroll');
  assert.equal(iframeCommands[0].frame, 1);
  assert.match(iframeCommands[0].ref, /^r[0-9a-f]+_s1_0$/);
});

test('targeted scroll fails with STALE_TARGET when container detaches or leaves captured scope', async t => {
  const html = `
    <style>html,body{margin:0;height:100vh;overflow:hidden;}</style>
    <div id="scope-box">
      <div id="feed" role="region" aria-label="Scoped Feed" style="height:200px;overflow-y:auto"><div style="height:1000px">Items</div></div>
    </div>
    <div id="outside"></div>`;

  // Detach before execution.
  {
    const { page, core } = await fixture(t, html, select(c => c.kind === 'scroll' && c.direction === 'down'));
    const plan = await core.observe('Scroll feed down', { scope: '#scope-box' });
    assert.ok(plan?.action.target);
    await page.evaluate(() => document.getElementById('feed').remove());
    await assert.rejects(core.act(plan), { code: 'STALE_TARGET' });
  }

  // Move out of captured scope before execution.
  {
    const { page, core } = await fixture(t, html, select(c => c.kind === 'scroll' && c.direction === 'down'));
    const plan = await core.observe('Scroll feed down', { scope: '#scope-box' });
    assert.ok(plan?.action.target);
    await page.evaluate(() => document.getElementById('outside').appendChild(document.getElementById('feed')));
    await assert.rejects(core.act(plan), { code: 'STALE_TARGET' });
  }
});

test('scroll container detection caps at 12 per frame by visible area and excludes redundant wrappers', async t => {
  const boxes = Array.from({ length: 15 }, (_, i) => {
    const size = 60 + i * 10;
    return `<div role="region" aria-label="Box ${i}" style="width:${size}px;height:${size}px;overflow-y:auto"><div style="height:1000px">Content ${i}</div></div>`;
  }).join('');
  const wrapped = `<div aria-label="Redundant Outer" style="width:220px;height:220px;overflow-y:auto"><div role="region" aria-label="Inner Feed" style="width:220px;height:220px;overflow-y:auto"><div style="height:1000px">Wrapped</div></div></div>`;
  const { core } = await fixture(t, `<style>body{display:flex;flex-wrap:wrap;gap:4px;}</style>${wrapped}${boxes}`);
  const snap = await core.snapshot();
  assert.equal(snap.scrollContainers?.length, 12);
  const names = snap.scrollContainers.map(c => c.name);
  assert.ok(!names.includes('Redundant Outer'), 'redundant outer wrapper should be excluded');
  assert.ok(names.includes('Inner Feed'), 'inner container should be kept');
  assert.ok(names.includes('Box 14'), 'largest box should be included');
  assert.ok(!names.includes('Box 0'), 'smallest boxes beyond cap should be dropped');
});

test('trajectory replay and Playwright codegen preserve optional scroll target locators', async t => {
  const html = `
    <style>body{margin:0;height:3000px;}#feed{height:240px;overflow-y:auto;border:1px solid #ccc;}</style>
    <div id="feed" role="region" aria-label="Replay Feed">
      ${feedItems(12)}
    </div>`;

  const store = new MemoryTrajectoryStore();
  let calls = 0;
  const decider = engine(q => {
    calls++;
    const match = Object.entries(q.criteria).find(
      ([, c]) => typeof c === 'object' && c.kind === 'scroll' && c.direction === 'down' && c.target?.name === 'Replay Feed',
    );
    return match?.[0] ?? '__none__';
  });

  const { page, core } = await fixture(t, html, decider);
  const first = await core.act('Scroll replay feed down', { scope: '#feed', trajectory: { store, record: true } });
  assert.equal(first.status, 'executed');
  assert.equal(calls, 1);

  // Reset scroll position and replay with zero LLM calls.
  await page.evaluate(() => { document.getElementById('feed').scrollTop = 0; window.scrollTo(0, 0); });
  const replayed = await core.act('Scroll replay feed down', { scope: '#feed', trajectory: { store, record: true } });
  assert.equal(replayed.status, 'executed');
  assert.equal(calls, 1, 'trajectory replay should not invoke decision engine');
  const pos = await page.evaluate(() => ({ windowY: window.scrollY, feedTop: document.getElementById('feed').scrollTop }));
  assert.equal(pos.windowY, 0);
  assert.ok(pos.feedTop > 0);

  // Verify Playwright codegen output for targeted vs untargeted scroll.
  const targetedRecord = extractTrajectory('k1', 'Scroll replay feed down', page.url(), [first]);
  const targetedCode = exportPlaywrightCode(targetedRecord, { format: 'steps' });
  assert.match(targetedCode, /getByRole\("region", \{ name: "Replay Feed", exact: true \}\)\.evaluate\(\(el, top\) => el\.scrollBy\(\{ top, behavior: 'instant' \}\), 600\);/);

  const untargetedCode = exportPlaywrightCode({
    version: 1,
    key: 'k2',
    instruction: 'Scroll page down',
    startRoute: '/',
    recordedAt: new Date().toISOString(),
    steps: [{ route: '/', kind: 'scroll', direction: 'down' }],
  }, { format: 'steps' });
  assert.equal(untargetedCode.trim(), 'await page.mouse.wheel(0, 600);');
});
