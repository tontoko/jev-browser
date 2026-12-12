import assert from 'node:assert/strict';
import test from 'node:test';
import { JevBrowser, MemoryTrajectoryStore } from '../dist/index.js';
import { waitForRelevantChange } from '../dist/completion.js';
import { domSource } from '../dist/dom-source.js';
import { capture, readbackIsCurrent } from '../dist/observation.js';
import { engine, fixtureBrowser, httpServer, semanticCandidates } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

test('assertSemantic returns freshness="verified" when an unrelated sibling iframe detaches during verification', async t => {
  const srv = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/banner') {
      res.end('<!doctype html><title>Banner</title><p>Promo</p>');
      return;
    }
    if (req.url === '/order') {
      res.end('<!doctype html><title>Order Status</title><p id="status" role="status">Order #42 Confirmed</p>');
      return;
    }
    res.end(`<!doctype html><title>Dashboard</title>
      <iframe id="ad-frame" name="ad-banner" src="/banner"></iframe>
      <iframe id="order-frame" name="order-status" src="/order"></iframe>`);
  });
  const page = await browser.newPage();
  await page.goto(srv.url);
  await page.frameLocator('iframe[name="order-status"]').locator('#status').waitFor();

  let detached = false;
  const decider = engine(async (question, request, name) => {
    if (!detached) {
      detached = true;
      await page.evaluate(() => document.getElementById('ad-frame')?.remove());
    }
    if (name.startsWith('source_')) {
      return semanticCandidates(question, request).find(([, c]) => String(c?.text ?? '').includes('Order #42 Confirmed'))?.[0] ?? '__none__';
    }
    return 'equivalent';
  });

  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); await srv.close(); });

  const results = await core.assertSemanticBatch([
    { actual: { description: 'order status message' }, expected: 'Order #42 is confirmed' },
  ]);
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'passed');
  assert.equal(results[0].freshness, 'verified');

  // Re-add banner iframe and verify locator-based assertSemantic also survives sibling detachment
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'ad-frame';
    f.name = 'ad-banner-2';
    f.src = '/banner';
    document.body.prepend(f);
  });
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 2);

  detached = false;
  const locatorResults = await core.assertSemanticBatch([
    {
      actual: { locator: page.frameLocator('iframe[name="order-status"]').locator('#status'), property: 'text' },
      expected: 'Order #42 is confirmed',
    },
  ]);
  assert.equal(locatorResults.length, 1);
  assert.equal(locatorResults[0].status, 'passed');
  assert.equal(locatorResults[0].freshness, 'verified');

  // Also verify readbackIsCurrent survives unrelated sibling iframe detachment
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'ad-frame';
    f.name = 'ad-banner-3';
    f.src = '/banner';
    document.body.prepend(f);
  });
  await page.waitForFunction(() => document.querySelectorAll('iframe').length === 2);
  await page.frame({ name: 'order-status' }).evaluate(() => {
    const ul = document.createElement('ul');
    ul.innerHTML = '<li>Order #42 Confirmed</li>';
    document.body.appendChild(ul);
  });
  const snap = await capture(page, { maxElements: 100, maxTexts: 100 });
  try {
    const orderRecord = snap.data.records?.find(r => r.context.includes('Order #42 Confirmed'));
    assert.ok(orderRecord, 'expected record in order iframe');
    await page.evaluate(() => document.getElementById('ad-frame')?.remove());
    assert.equal(await readbackIsCurrent(page, snap, orderRecord.id), true);
  } finally {
    await snap.dispose();
  }
});

test('trajectory replay clicks the recorded checkout iframe with zero LLM calls when a sibling banner iframe shifts indices', async t => {
  let bannerMode = false;
  const srv = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/banner') {
      res.end(`<!doctype html><title>Promo Banner</title>
        <button id="banner-pay" onclick="window.parent.postMessage('banner-clicked','*')">Pay now</button>`);
      return;
    }
    if (req.url === '/checkout') {
      res.end(`<!doctype html><title>Checkout Frame</title>
        <button id="checkout-pay" onclick="window.parent.postMessage('checkout-clicked','*')">Pay now</button>`);
      return;
    }
    res.end(`<!doctype html><title>Shop</title>
      <div id="result">pending</div>
      <script>
        window.addEventListener('message', e => { document.getElementById('result').textContent = e.data; });
      </script>
      ${bannerMode ? '<iframe name="promo-banner" src="/banner"></iframe>' : ''}
      <iframe name="checkout-frame" src="/checkout"></iframe>`);
  });

  const page = await browser.newPage();
  const store = new MemoryTrajectoryStore();
  let llmCalls = 0;
  const decider = engine(async (question) => {
    llmCalls += 1;
    const match = Object.entries(question.criteria).find(
      ([, c]) => typeof c === 'object' && (c.name === 'Pay now' || c.target?.name === 'Pay now'),
    );
    return match?.[0] ?? Object.keys(question.criteria)[0];
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); await srv.close(); });

  // First run: record trajectory with only checkout-frame (frame index 1)
  await page.goto(srv.url);
  await page.frameLocator('iframe[name="checkout-frame"]').locator('#checkout-pay').waitFor();
  const first = await core.run('Click Pay now in checkout', {
    trajectory: { store, record: true },
    until: async p => (await p.locator('#result').textContent()) === 'checkout-clicked',
  });
  assert.equal(first.status, 'complete');
  assert.ok(llmCalls > 0);

  // Second run: enable promo-banner BEFORE checkout-frame (shifting checkout-frame from index 1 -> 2),
  // with an identical "Pay now" button inside promo-banner!
  bannerMode = true;
  llmCalls = 0;
  await page.goto(srv.url);
  await page.frameLocator('iframe[name="promo-banner"]').locator('#banner-pay').waitFor();
  await page.frameLocator('iframe[name="checkout-frame"]').locator('#checkout-pay').waitFor();

  const second = await core.run('Click Pay now in checkout', {
    trajectory: { store, record: true },
    until: async p => (await p.locator('#result').textContent()) === 'checkout-clicked',
  });
  assert.equal(second.status, 'complete');
  assert.equal(second.replay?.hit, true);
  assert.equal(llmCalls, 0, 'zero LLM calls must be made during shifted-iframe trajectory replay');
  assert.equal(await page.locator('#result').textContent(), 'checkout-clicked');
});

test('trajectory self-healing locates renamed control in a shifted iframe instead of searching only the banner iframe', async t => {
  let drifted = false;
  const srv = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/banner') {
      res.end(`<!doctype html><title>Promo Banner</title>
        <button id="banner-cta" onclick="window.parent.postMessage('banner-clicked','*')">Dismiss ad</button>`);
      return;
    }
    if (req.url === '/checkout') {
      const label = drifted ? 'Complete payment' : 'Pay now';
      res.end(`<!doctype html><title>Checkout Frame</title>
        <button id="checkout-pay" onclick="window.parent.document.getElementById('result').textContent='checkout-healed'">${label}</button>`);
      return;
    }
    res.end(`<!doctype html><title>Shop</title>
      <div id="result">pending</div>
      <script>
        window.addEventListener('message', e => { document.getElementById('result').textContent = e.data; });
      </script>
      ${drifted ? '<iframe name="promo-banner" src="/banner"></iframe>' : ''}
      <iframe name="checkout-frame" src="/checkout"></iframe>`);
  });

  const page = await browser.newPage();
  const store = new MemoryTrajectoryStore();
  const recordEngine = engine(async (question) => {
    const match = Object.entries(question.criteria).find(
      ([, c]) => typeof c === 'object' && (c.name === 'Pay now' || c.target?.name === 'Pay now'),
    );
    return match?.[0] ?? Object.keys(question.criteria)[0];
  });
  const repairCandidatesSeen = [];
  const repairEngine = engine(async (question) => {
    repairCandidatesSeen.push(Object.values(question.criteria).filter(c => typeof c === 'object'));
    return Object.entries(question.criteria).find(([, c]) => typeof c === 'object' && c.name === 'Complete payment')?.[0] ?? '__none__';
  });
  const core = new JevBrowser({ page, engine: recordEngine });
  t.after(async () => { await core.close(); await page.close(); await srv.close(); });

  await page.goto(srv.url);
  await page.frameLocator('iframe[name="checkout-frame"]').locator('#checkout-pay').waitFor();
  const first = await core.run('Submit checkout payment', {
    trajectory: { store, record: true },
    until: async p => (await p.locator('#result').textContent()) === 'checkout-healed',
  });
  assert.equal(first.status, 'complete');

  // Drift: prepend banner iframe AND rename checkout button
  drifted = true;
  await page.goto(srv.url);
  await page.frameLocator('iframe[name="promo-banner"]').locator('#banner-cta').waitFor();
  await page.frameLocator('iframe[name="checkout-frame"]').locator('#checkout-pay').waitFor();

  const healed = await core.run('Submit checkout payment', {
    trajectory: { store, record: true, selfHeal: true, repairEngine },
    strictHeal: true,
    until: async p => (await p.locator('#result').textContent()) === 'checkout-healed',
  });
  assert.equal(healed.status, 'healed');
  assert.equal(healed.replay?.hit, true);
  assert.equal(healed.replay?.repairedSteps, 1);
  assert.equal(await page.locator('#result').textContent(), 'checkout-healed');
  assert.equal(repairCandidatesSeen.length, 1);
  assert.equal(repairCandidatesSeen[0].some(c => c.name === 'Complete payment'), true);
  assert.equal(repairCandidatesSeen[0].some(c => c.name === 'Dismiss ad'), false);
});

test('dynamic iframe insertion wakes waitForRelevantChange promptly while scoped waits ignore external iframes', async t => {
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });

  await page.setContent(`<!doctype html>
    <div id="inside"><p>Inside region</p></div>
    <div id="outside"><p>Outside region</p></div>`);

  // 1. Unscoped capture wakes immediately when a new iframe is injected
  const unscoped = await capture(page, { maxElements: 50, maxTexts: 50 });
  try {
    const started = performance.now();
    const waitPromise = waitForRelevantChange(page, unscoped, 2500, new AbortController().signal);
    setTimeout(() => {
      page.evaluate(() => {
        const f = document.createElement('iframe');
        f.name = 'payment-3ds';
        f.title = '3DS Verification';
        f.srcdoc = '<p>Verify card</p>';
        document.body.appendChild(f);
      }).catch(() => undefined);
    }, 50);
    const changed = await waitPromise;
    const elapsed = performance.now() - started;
    assert.equal(changed, true);
    assert.ok(elapsed < 1500, `expected prompt wake-up on iframe mount, took ${Math.round(elapsed)}ms`);
  } finally {
    await unscoped.dispose();
  }

  // 2. Scoped capture ignores an iframe injected outside the scope roots
  const scoped = await capture(page, { scope: '#inside', maxElements: 50, maxTexts: 50 });
  try {
    const scopedWait = waitForRelevantChange(page, scoped, 250, new AbortController().signal);
    setTimeout(() => {
      page.evaluate(() => {
        const f = document.createElement('iframe');
        f.name = 'outside-ad';
        f.srcdoc = '<p>Ad</p>';
        document.getElementById('outside')?.appendChild(f);
      }).catch(() => undefined);
    }, 30);
    assert.equal(await scopedWait, false, 'scoped capture must ignore iframes attached outside its scope roots');
  } finally {
    await scoped.dispose();
  }
});

test('JevDOM.progressChanged() and JevDOM.observe().changeKey match identically with visible iframes', async t => {
  const page = await browser.newPage();
  t.after(async () => { await page.close(); });

  await page.setContent(`<!doctype html>
    <h1>Checkout</h1>
    <button>Pay</button>
    <iframe name="card-frame" title="Card Input" srcdoc="<p>Card</p>" style="width:200px;height:100px"></iframe>`);

  await page.addScriptTag({ content: `${domSource}; globalThis.__testJevDom = JevDOM;` });
  const keys = await page.evaluate(async () => {
    const dom = globalThis.__testJevDom;
    const observed = dom.observe({ maxElements: 100, maxTexts: 100 });
    const baseline = dom.progressChanged();
    const unchanged = dom.progressChanged(observed.changeKey);
    const f = document.createElement('iframe');
    f.name = 'three-ds';
    f.title = '3DS Challenge';
    f.srcdoc = '<p>Challenge</p>';
    f.style.width = '200px';
    f.style.height = '100px';
    document.body.appendChild(f);
    await Promise.resolve();
    const afterInsert = dom.progressChanged(observed.changeKey);
    return { observedKey: observed.changeKey, baseline, unchanged, afterInsert };
  });

  assert.equal(keys.observedKey, keys.baseline, 'observe().changeKey and progressChanged() must be byte-identical with iframes');
  assert.equal(keys.unchanged, false);
  assert.equal(keys.afterInsert, true);
});
