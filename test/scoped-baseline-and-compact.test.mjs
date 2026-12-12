import assert from 'node:assert/strict';
import test from 'node:test';
import {
  JevBrowser,
  diffSnapshots,
  formatCompactDiff,
  formatCompactFindResults,
  formatCompactSnapshot,
} from '../dist/index.js';
import { baselineScopeKey } from '../dist/browser/snapshot-baseline.js';
import { fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => {
  browser = await fixtureBrowser();
});
test.after(async () => {
  await browser.close();
});

test('findElements, diagnose, and annotated takeScreenshot preserve snapshotDiff baseline while keeping live refs', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
  });

  await page.setContent(`
    <main>
      <h1>Orders</h1>
      <button id="toggle" type="button" onclick="document.getElementById('status').textContent='Approved'">Approve</button>
      <p id="status">Pending</p>
    </main>
  `);

  // Establish baseline via explicit snapshot
  await core.snapshot();

  // Mutate the page, then interleave helper calls before snapshotDiff
  const found = await core.findElements({ role: 'button', text: 'Approve' });
  assert.equal(found.total, 1);
  const approveRef = found.elements[0].id;

  // Live ref from findElements must work for native click
  await core.native({ command: 'click', ref: approveRef });

  // Interleave diagnose and annotated takeScreenshot after mutation
  const diag = await core.diagnose();
  assert.equal(diag.counts.buttons, 1);
  const shot = await core.takeScreenshot({ annotate: true, type: 'png' });
  assert.ok(Array.isArray(shot.annotations) && shot.annotations.length >= 1);

  // snapshotDiff must compare against the original explicit snapshot baseline, not the helper captures
  const diff = await core.snapshotDiff();
  assert.equal(diff.addedTexts.some(x => x.text === 'Approved'), true);
  assert.equal(diff.removedTexts.some(x => x.text === 'Pending'), true);
  const compact = formatCompactDiff(diff);
  assert.notEqual(compact.compact, '(no changes)');
  assert.match(compact.compact, /\+text: Approved/);
  assert.match(compact.compact, /-text: Pending/);
});

test('selectPage preserves independent per-tab baselines and scoped/excluded calls do not overwrite full-page baselines', async t => {
  const context = await browser.newContext();
  const pageA = await context.newPage();
  const core = new JevBrowser({ page: pageA });
  t.after(async () => {
    await core.close();
    await context.close();
  });

  await pageA.setContent(`
    <main>
      <section id="panel-a">
        <p id="a-msg">Tab A v1</p>
        <button id="a-btn">Action A</button>
      </section>
      <aside id="sidebar">
        <p id="side-msg">Sidebar v1</p>
      </aside>
    </main>
  `);

  // Full-page baseline on Tab A
  const fullSnapA = await core.snapshot();
  assert.ok(fullSnapA.elements.length >= 1);

  // Scoped snapshot on Tab A (#panel-a) must not overwrite full-page baseline
  await core.snapshot({ scope: '#panel-a' });
  // Excluded snapshot with differently ordered exclude selectors normalizes to the same scope key
  assert.equal(
    baselineScopeKey({ scope: ' #panel-a ', exclude: ['.b', '.a'] }),
    baselineScopeKey({ scope: '#panel-a', exclude: ['.a', '.b', '.a'] }),
  );
  // Ref-based scope is non-reusable (undefined key)
  assert.equal(baselineScopeKey({ scope: fullSnapA.elements[0].id }), undefined);
  await core.snapshot({ exclude: ['#sidebar'] });

  // Open Tab B via native tabs tool and establish Tab B's own baseline
  await core.native({ command: 'tabs', action: 'new' });
  const pageB = core.page;
  assert.notEqual(pageB, pageA);
  await pageB.setContent('<main><p id="b-msg">Tab B v1</p><button>Action B</button></main>');
  const firstDiffB = await core.snapshotDiff();
  // Tab B had no baseline of its own (must NOT diff against Tab A)
  assert.equal(firstDiffB.fromUrl, undefined);
  assert.equal(firstDiffB.addedTexts.some(x => x.text === 'Tab B v1'), true);

  // Mutate Tab B and verify clean Tab B diff
  await pageB.evaluate(() => {
    document.getElementById('b-msg').textContent = 'Tab B v2';
  });
  const secondDiffB = await core.snapshotDiff();
  assert.equal(secondDiffB.addedTexts.some(x => x.text === 'Tab B v2'), true);
  assert.equal(secondDiffB.removedTexts.some(x => x.text === 'Tab B v1'), true);

  // Switch back to Tab A (index 0) and mutate sidebar + panel-a
  await core.native({ command: 'tabs', action: 'select', index: 0 });
  assert.equal(core.page, pageA);
  await pageA.evaluate(() => {
    document.getElementById('a-msg').textContent = 'Tab A v2';
    document.getElementById('side-msg').textContent = 'Sidebar v2';
  });

  // Scoped diff on #panel-a compares against Tab A's #panel-a baseline
  const scopedDiffA = await core.snapshotDiff({ scope: '#panel-a' });
  assert.equal(scopedDiffA.addedTexts.some(x => x.text === 'Tab A v2'), true);
  assert.equal(scopedDiffA.removedTexts.some(x => x.text === 'Tab A v1'), true);
  assert.equal(scopedDiffA.addedTexts.some(x => x.text === 'Sidebar v2'), false);

  // Full-page diff on Tab A STILL compares against Tab A's original full-page baseline (seeing both panel-a and sidebar)
  const fullDiffA = await core.snapshotDiff();
  assert.equal(fullDiffA.addedTexts.some(x => x.text === 'Tab A v2'), true);
  assert.equal(fullDiffA.addedTexts.some(x => x.text === 'Sidebar v2'), true);
  assert.equal(fullDiffA.removedTexts.some(x => x.text === 'Sidebar v1'), true);
  assert.equal(fullDiffA.removedTexts.some(x => x.text === 'Tab B v2'), false);
});

test('readOnly-only mutation renders [readOnly=true]/[readOnly=false] and never empty brackets', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
  });

  await page.setContent('<form><label>Email <input id="email" type="email" /></label></form>');
  await core.snapshot();

  await page.evaluate(() => {
    document.getElementById('email').readOnly = true;
  });
  const toReadOnly = formatCompactDiff(await core.snapshotDiff());
  assert.equal(toReadOnly.summary.changedElements, 1);
  assert.match(toReadOnly.compact, /~ @r[a-f0-9]+_e0_\d+ textbox "Email" \[readOnly=true\]/);
  assert.equal(toReadOnly.compact.includes('[]'), false);

  await page.evaluate(() => {
    document.getElementById('email').readOnly = false;
  });
  const toEditable = formatCompactDiff(await core.snapshotDiff());
  assert.equal(toEditable.summary.changedElements, 1);
  assert.match(toEditable.compact, /~ @r[a-f0-9]+_e0_\d+ textbox "Email" \[readOnly=false\]/);
  assert.equal(toEditable.compact.includes('[]'), false);
});

test('<select> options summary and selection/option mutations render in compact snapshot and diff', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
  });

  await page.setContent(`
    <form>
      <label for="plan">Plan</label>
      <select id="plan" name="plan">
        <option value="free" selected>Free</option>
        <option value="starter">Starter</option>
        <option value="pro">Pro</option>
        <option value="team">Team</option>
        <option value="business">Business</option>
        <option value="enterprise">Enterprise</option>
      </select>
    </form>
  `);

  const snap = await core.snapshot();
  const compactSnap = formatCompactSnapshot(snap);
  assert.match(compactSnap.compact, /selected=Free/);
  assert.match(compactSnap.compact, /options=Free\|Starter\|Pro\|Team\|Business\|\+1 more/);

  // Change selected option
  await page.selectOption('#plan', 'pro');
  const selDiff = await core.snapshotDiff();
  assert.equal(selDiff.summary.changedElements, 1);
  const compactSelDiff = formatCompactDiff(selDiff);
  assert.match(compactSelDiff.compact, /selected=Free->Pro/);

  // Add option, remove option, and disable an option
  await page.evaluate(() => {
    const select = document.getElementById('plan');
    select.options[0].disabled = true;
    select.options[1].remove();
    const opt = document.createElement('option');
    opt.value = 'custom';
    opt.textContent = 'Custom';
    select.appendChild(opt);
  });
  const optDiff = await core.snapshotDiff();
  assert.equal(optDiff.summary.changedElements, 1);
  const compactOptDiff = formatCompactDiff(optDiff);
  assert.match(compactOptDiff.compact, /options\+=Custom/);
  assert.match(compactOptDiff.compact, /options-=Starter/);
  assert.match(compactOptDiff.compact, /optionDisabled=Free:true/);
});

test('multiset text diff preserves duplicate text additions and removals', () => {
  const base = {
    id: 's1',
    url: 'https://example.test/list',
    title: 'List',
    elements: [],
    texts: [{ id: 't1', frame: 0, role: 'status', text: 'Validation error', context: '' }],
    truncated: false,
    truncatedElements: false,
    truncatedTexts: false,
    scroll: { y: 0, maxY: 0, height: 600 },
  };
  const withDup = {
    ...base,
    id: 's2',
    texts: [
      { id: 't1', frame: 0, role: 'status', text: 'Validation error', context: '' },
      { id: 't2', frame: 0, role: 'status', text: 'Validation error', context: '' },
    ],
  };

  const added = diffSnapshots(base, withDup);
  assert.equal(added.summary.addedTexts, 1);
  assert.equal(added.summary.removedTexts, 0);
  assert.equal(added.addedTexts[0].text, 'Validation error');

  const removed = diffSnapshots(withDup, base);
  assert.equal(removed.summary.addedTexts, 0);
  assert.equal(removed.summary.removedTexts, 1);
  assert.equal(removed.removedTexts[0].text, 'Validation error');
});

test('compact snapshot and diff emit omitted-count markers and accurate truncated flags', () => {
  const makeText = (i, prefix) => ({ id: `${prefix}${i}`, frame: 0, role: 'paragraph', text: `${prefix} item ${i}`, context: '' });
  const snap70 = {
    id: 's70',
    url: 'https://example.test/long',
    title: 'Long Page',
    elements: [],
    texts: Array.from({ length: 70 }, (_, i) => makeText(i, 'Visible')),
    truncated: false,
    truncatedElements: false,
    truncatedTexts: false,
    scroll: { y: 0, maxY: 0, height: 600 },
  };
  const compactSnap = formatCompactSnapshot(snap70);
  assert.equal(compactSnap.truncated, true);
  assert.ok(compactSnap.compact.includes('... (+10 more text items)'));

  const prevSnap = {
    ...snap70,
    id: 'prev',
    texts: Array.from({ length: 25 }, (_, i) => makeText(i, 'Old')),
  };
  const nextSnap = {
    ...snap70,
    id: 'next',
    texts: Array.from({ length: 35 }, (_, i) => makeText(i, 'New')),
  };
  const compactDiff = formatCompactDiff(diffSnapshots(prevSnap, nextSnap));
  assert.equal(compactDiff.truncated, true);
  assert.ok(compactDiff.compact.includes('... (+5 more added text items)'));
  assert.ok(compactDiff.compact.includes('... (+5 more removed text items)'));
});

test('duplicate (role, name) controls include disambiguating context/formName while unique controls stay compact', async t => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
  });

  await page.setContent(`
    <main>
      <button id="unique">Save All</button>
      <table>
        <tr><td>Alice</td><td><button type="button">Delete</button></td></tr>
        <tr><td>Bob</td><td><button type="button">Delete</button></td></tr>
      </table>
      <form aria-label="Billing Form"><button type="submit">Apply</button></form>
      <form aria-label="Shipping Form"><button type="submit">Apply</button></form>
    </main>
  `);

  const snap = await core.snapshot();
  const compactSnap = formatCompactSnapshot(snap);
  const lines = compactSnap.compact.split('\n');

  const uniqueLine = lines.find(l => l.includes('"Save All"'));
  assert.ok(uniqueLine);
  assert.equal(uniqueLine.includes('context='), false);
  assert.equal(uniqueLine.includes('form='), false);

  const deleteLines = lines.filter(l => l.includes('"Delete"'));
  assert.equal(deleteLines.length, 2);
  assert.ok(deleteLines.some(l => l.includes('context=') && l.includes('Alice')));
  assert.ok(deleteLines.some(l => l.includes('context=') && l.includes('Bob')));

  const applyLines = lines.filter(l => l.includes('"Apply"'));
  assert.equal(applyLines.length, 2);
  assert.ok(applyLines.some(l => l.includes('form=Billing Form')));
  assert.ok(applyLines.some(l => l.includes('form=Shipping Form')));

  const foundDeletes = formatCompactFindResults(await core.findElements({ role: 'button', text: 'Delete' }));
  assert.ok(foundDeletes.compact.includes('Alice'));
  assert.ok(foundDeletes.compact.includes('Bob'));
});
