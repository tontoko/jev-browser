import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { z } from 'zod';
import { JevBrowser } from '../dist/index.js';
import { capture, readbackIsCurrent, verifyCapturedTarget } from '../dist/observation.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

const stripNonce = value => JSON.parse(JSON.stringify(value).replace(/"id":"r[0-9a-f]+_/g, '"id":"r_'));

test('includeHandles: false returns identical structured data with zero allocated element handles', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const rows = Array.from(
    { length: 25 },
    (_, i) =>
      `<tr><td>Item ${i}</td><td>${i % 2 === 0 ? 'Active' : 'Paused'}</td><td><input type="checkbox" aria-label="Select ${i}" ${i % 2 === 0 ? 'checked' : ''}></td><td><a href="/items/${i}">Open</a></td><td><button type="button">Edit</button></td></tr>`,
  ).join('');
  await page.setContent(
    `<title>Inventory Report</title><main><h1>Inventory</h1><table><tbody>${rows}</tbody></table></main>`,
  );

  const full = await capture(page, { maxElements: 200, maxTexts: 200 });
  const readOnly = await capture(page, { maxElements: 200, maxTexts: 200, includeHandles: false });
  t.after(async () => {
    await full.dispose();
    await readOnly.dispose();
  });

  assert.ok(full.refs.size > 0, 'default capture should populate live ElementHandle refs');
  assert.equal(readOnly.refs.size, 0, 'includeHandles: false must allocate zero refs');
  assert.equal(readOnly.data.title, 'Inventory Report');
  assert.deepEqual(readOnly.data.scroll, full.data.scroll);
  assert.deepEqual(stripNonce(readOnly.data.elements), stripNonce(full.data.elements));
  assert.deepEqual(readOnly.data.texts, full.data.texts);
  assert.deepEqual(readOnly.data.records, full.data.records);
});

test('extract() and readbackIsCurrent() skip frame.evaluateHandle() while returning identical results', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(
    `<title>Orders</title><main><h1>Orders</h1><ul><li>Order #101 - Confirmed <button type="button">View</button></li><li>Order #102 - Shipped <button type="button">View</button></li></ul></main>`,
  );

  // Verify extract() skips evaluateHandle on main frame.
  const mainFrame = page.mainFrame();
  const origEvalHandle = mainFrame.evaluateHandle.bind(mainFrame);
  let handleCalls = 0;
  mainFrame.evaluateHandle = (...args) => {
    handleCalls++;
    return origEvalHandle(...args);
  };
  t.after(() => {
    mainFrame.evaluateHandle = origEvalHandle;
  });

  const core = new JevBrowser({
    page,
    engine: engine(question => Object.keys(question.criteria).find(k => k !== '__none__') ?? '__none__'),
  });
  t.after(() => core.close());

  const extracted = await core.extract('First order status', z.object({ status: z.string() }));
  assert.equal(handleCalls, 0, 'extract() must not call frame.evaluateHandle()');
  assert.ok(extracted.data.status.length > 0);

  // Verify readbackIsCurrent() skips evaluateHandle on reread.
  mainFrame.evaluateHandle = origEvalHandle;
  const captured = await capture(page, { maxElements: 100, maxTexts: 100 });
  t.after(() => captured.dispose());
  const firstRecord = captured.data.records?.find(r => r.context.includes('Order #101'));
  assert.ok(firstRecord, 'expected record for Order #101');

  handleCalls = 0;
  mainFrame.evaluateHandle = (...args) => {
    handleCalls++;
    return origEvalHandle(...args);
  };
  const current = await readbackIsCurrent(page, captured, firstRecord.id);
  assert.equal(current, true);
  assert.equal(handleCalls, 0, 'readbackIsCurrent() must not call frame.evaluateHandle()');

  // Mutating the record invalidates readbackIsCurrent().
  await page.evaluate(() => {
    const li = document.querySelector('li');
    if (li) li.firstChild.textContent = 'Order #101 - Cancelled ';
  });
  const afterMutation = await readbackIsCurrent(page, captured, firstRecord.id);
  assert.equal(afterMutation, false);
});

test('snapshot() keeps live ElementHandle refs for native click, scoped refs, and stale target rejection', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`
    <main>
      <section id="panel">
        <button id="inc" type="button" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">Increment</button>
        <span id="count">0</span>
      </section>
    </main>
  `);
  const core = new JevBrowser({ page, engine: engine(() => '__none__') });
  t.after(() => core.close());

  const snap = await core.snapshot();
  const btn = snap.elements.find(el => el.role === 'button' && el.name === 'Increment');
  assert.ok(btn, 'expected Increment button in snapshot');

  // Scoped snapshot using ref resolves live handle.
  const scoped = await core.snapshot({ scope: btn.id });
  assert.equal(scoped.elements.length, 1);
  assert.equal(scoped.elements[0].name, 'Increment');

  // Click via native ref resolution using the freshly scoped snapshot ref.
  await core.native({ command: 'click', ref: scoped.elements[0].id });
  assert.equal(await page.locator('#count').textContent(), '1');

  // Verify verifyCapturedTarget rejects stale targets after DOM removal.
  const captured = await capture(page, { maxElements: 50, maxTexts: 50 });
  t.after(() => captured.dispose());
  const liveRef = [...captured.refs.values()].find(r => r.info.name === 'Increment');
  assert.ok(liveRef);
  await verifyCapturedTarget(page, captured, liveRef);

  await page.evaluate(() => document.getElementById('inc')?.remove());
  await assert.rejects(
    verifyCapturedTarget(page, captured, liveRef),
    err => err.code === 'STALE_TARGET',
  );
});

test('nested records, shadow DOM context text, and checkbox/radio/switch states are accurate', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`
    <title>Complex DOM</title>
    <main>
      <article id="outer">
        <h2>Outer Article</h2>
        <ul>
          <li id="inner-1">Inner Item One <button type="button">Pick 1</button></li>
          <li id="inner-2">Inner Item Two</li>
        </ul>
      </article>
      <fieldset>
        <legend>Preferences</legend>
        <label><input id="cb-on" type="checkbox" checked> Email alerts</label>
        <label><input id="cb-mixed" type="checkbox"> Partial sync</label>
        <label><input id="rad-a" type="radio" name="mode" checked> Fast</label>
        <label><input id="rad-b" type="radio" name="mode"> Thorough</label>
        <button id="sw" type="button" role="switch" aria-checked="true">Dark mode</button>
      </fieldset>
      <div id="shadow-host"></div>
    </main>
    <script>
      document.getElementById('cb-mixed').indeterminate = true;
      const host = document.getElementById('shadow-host');
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<section><span>Shadow Banner</span><button type="button">Shadow Action</button></section>';
    </script>
  `);

  const captured = await capture(page, { maxElements: 100, maxTexts: 100 });
  t.after(() => captured.dispose());

  // Nested records: inner <li> records must reference the outer <article> record as parentId and share textIds.
  const outer = captured.data.records?.find(r => r.context.includes('Outer Article'));
  const inner1 = captured.data.records?.find(r => r.context.includes('Inner Item One') && r.id !== outer?.id);
  const inner2 = captured.data.records?.find(r => r.context.includes('Inner Item Two') && r.id !== outer?.id);
  assert.ok(outer && inner1 && inner2, 'expected outer and both inner records');
  assert.equal(inner1.parentId, outer.id);
  assert.equal(inner2.parentId, outer.id);
  for (const tid of inner1.textIds) {
    assert.ok(outer.textIds.includes(tid), `outer record should include child textId ${tid}`);
  }

  // Checkbox / radio / switch states in elements and texts.
  const cbOn = captured.data.elements.find(e => e.role === 'checkbox' && e.name === 'Email alerts');
  const cbMixed = captured.data.elements.find(e => e.role === 'checkbox' && e.name === 'Partial sync');
  const radA = captured.data.elements.find(e => e.role === 'radio' && e.name === 'Fast');
  const sw = captured.data.elements.find(e => e.role === 'switch' && e.name === 'Dark mode');
  assert.equal(cbOn?.checked, true);
  assert.equal(cbMixed?.checked, 'mixed');
  assert.equal(radA?.checked, true);
  assert.equal(sw?.checked, true);

  const cbOnText = captured.data.texts.find(x => x.role === 'checkbox' && x.text === 'Email alerts');
  const cbMixedText = captured.data.texts.find(x => x.role === 'checkbox' && x.text === 'Partial sync');
  const swText = captured.data.texts.find(x => x.role === 'switch' && x.text === 'Dark mode' && typeof x.value === 'boolean');
  assert.equal(cbOnText?.value, true);
  assert.equal(cbMixedText?.value, undefined);
  assert.equal(swText?.value, true);

  // Shadow DOM context text.
  const shadowBtn = captured.data.elements.find(e => e.name === 'Shadow Action');
  assert.ok(shadowBtn, 'expected Shadow Action button');
  assert.match(shadowBtn.context, /Shadow Banner/);
});

test('multi-frame capture preserves main-frame title and scroll even when selection targets a child frame', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`
    <title>Main Host Title</title>
    <div style="height: 2000px">
      <h1>Host Page</h1>
      <iframe id="child" srcdoc="<title>Child Frame</title><button id='child-btn' type='button'>Child Action</button>"></iframe>
    </div>
  `);
  await page.evaluate(() => window.scrollTo(0, 150));
  const childFrame = page.frames().find(f => f !== page.mainFrame());
  assert.ok(childFrame, 'expected child iframe');
  const childBtn = await childFrame.locator('#child-btn').elementHandle();
  assert.ok(childBtn, 'expected child button handle');
  t.after(() => childBtn.dispose());

  // Multi-frame full capture.
  const full = await capture(page, { maxElements: 100, maxTexts: 100 });
  t.after(() => full.dispose());
  assert.equal(full.data.title, 'Main Host Title');
  assert.ok(full.data.scroll.y >= 100, `expected scroll.y >= 100, got ${full.data.scroll.y}`);
  assert.ok(full.data.elements.some(e => e.name === 'Child Action' && e.frame > 0));

  // Selection filtering out main frame with includeHandles: false must still fall back to main frame title/scroll.
  const childOnly = await capture(page, {
    maxElements: 100,
    maxTexts: 100,
    includeHandles: false,
    selection: { frame: childFrame, roots: [childBtn] },
  });
  t.after(() => childOnly.dispose());
  assert.equal(childOnly.refs.size, 0);
  assert.equal(childOnly.data.title, 'Main Host Title');
  assert.ok(childOnly.data.scroll.y >= 100, `expected fallback scroll.y >= 100, got ${childOnly.data.scroll.y}`);
  assert.equal(childOnly.data.elements.length, 1);
  assert.equal(childOnly.data.elements[0].name, 'Child Action');
});

test('takeScreenshot({ annotate: true }) batches badge placement, caps at 60, and cleans up overlay', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const buttons = Array.from(
    { length: 70 },
    (_, i) => `<button type="button" style="margin:2px">Btn ${i}</button>`,
  ).join('');
  await page.setContent(`
    <main>
      <h1>Batch Annotate</h1>
      <button type="button" style="width:1px;height:1px;padding:0;border:0;overflow:hidden">Tiny</button>
      <div>${buttons}</div>
    </main>
  `);
  const core = new JevBrowser({ page, engine: engine(() => '__none__'), maxElements: 200 });
  t.after(() => core.close());

  const shot = await core.takeScreenshot({ annotate: true, type: 'png' });
  assert.ok(Array.isArray(shot.annotations));
  assert.equal(shot.annotations.length, 60, 'annotations should cap at 60 visible main-frame elements');
  assert.equal(shot.annotations[0].index, 1);
  assert.equal(shot.annotations[59].index, 60);
  assert.ok(!shot.annotations.some(a => a.name === 'Tiny'), 'tiny <2x2 element should be skipped');
  assert.equal(typeof shot.data, 'string');
  assert.ok(shot.data.length > 100);

  const overlayPresent = await page.evaluate(() => Boolean(document.getElementById('__jev_som_overlay')));
  assert.equal(overlayPresent, false, 'overlay must be cleaned up after screenshot');
});
