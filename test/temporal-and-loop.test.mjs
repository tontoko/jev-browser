import test from 'node:test';
import assert from 'node:assert/strict';
import { JevBrowser } from '../dist/index.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

test('pre-filled date, time, and datetime-local inputs are cleanly overwritten with normalized values and events', async t => {
  const page = await browser.newPage();
  await page.setContent(`
    <form id="f">
      <label>Lesson date <input id="d" name="date" type="date" value="2026-01-01" required></label>
      <label>Start time <input id="t" name="time" type="time" value="08:00" required></label>
      <label>Reminder <input id="dt" name="reminder" type="datetime-local" value="2026-01-01T07:30"></label>
      <button type="submit">Save schedule</button>
    </form>
    <p id="events"></p>
    <ul id="saved"></ul>
    <script>
      const log = [];
      for (const el of document.querySelectorAll('input')) {
        el.addEventListener('change', () => log.push(el.name + ':' + el.value));
      }
      document.getElementById('f').onsubmit = e => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const li = document.createElement('li');
        li.textContent = fd.get('date') + ' ' + fd.get('time') + ' ' + fd.get('reminder');
        document.getElementById('saved').appendChild(li);
        document.getElementById('events').textContent = log.join(',');
      };
    </script>
  `);
  const decider = engine((q, r, id) => {
    if (id.startsWith('bind_')) {
      const idx = Number(id.slice(5));
      const names = ['Lesson date', 'Start time', 'Reminder'];
      return r.state.page.elements.find(e => e.name === names[idx])?.id ?? '__none__';
    }
    if (id.startsWith('effect_')) return r.state.actions?.[id.slice(7)]?.target?.name === 'Save schedule' ? 'commit' : 'advance';
    if (id === 'action') return c => c?.kind === 'click' && c.target?.name === 'Save schedule';
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  const result = await core.run('Update the lesson date, start time, and reminder, then save.', {
    values: { date: '2026/12/5', time: '9:5', reminder: '2026/12/5 8:45' },
    until: async p => (await p.locator('#saved li').textContent()) === '2026-12-05 09:05 2026-12-05T08:45',
    settleTimeoutMs: 500,
    timeoutMs: 8000,
  });

  assert.equal(result.status, 'complete');
  assert.equal(await page.locator('#d').inputValue(), '2026-12-05');
  assert.equal(await page.locator('#t').inputValue(), '09:05');
  assert.equal(await page.locator('#dt').inputValue(), '2026-12-05T08:45');
  const events = await page.locator('#events').textContent();
  assert.match(events, /date:2026-12-05/);
  assert.match(events, /time:09:05/);
});

test('same-state loop injects stuckAction recovery hint and stops early with no-progress instead of exhausting maxSteps', async t => {
  const page = await browser.newPage();
  await page.setContent('<button id="noop" type="button">No-op button</button>');
  const seenStuck = [];
  const decider = engine((q, r, id) => {
    if (id === 'action') {
      if (r.state.stuckAction) seenStuck.push(r.state.stuckAction);
      return c => c?.kind === 'click' && c.target?.name === 'No-op button';
    }
    if (id.startsWith('effect_')) return 'advance';
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  const result = await core.run('Click the button until done.', {
    maxSteps: 50,
    maxNoProgressSteps: 3,
    settleTimeoutMs: 100,
    timeoutMs: 8000,
  });

  assert.equal(result.status, 'stopped');
  assert.equal(result.reason, 'no-progress');
  assert.equal(result.steps.length, 3);
  assert.equal(seenStuck.length, 2);
  assert.equal(seenStuck[0].attempts, 1);
  assert.equal(seenStuck[1].attempts, 2);
});

test('actor can recover from stuckAction hint by choosing a working alternative control', async t => {
  const page = await browser.newPage();
  await page.setContent(`
    <button id="broken" type="button">Broken submit</button>
    <button id="working" type="button" onclick="document.getElementById('out').textContent='DONE'">Real submit</button>
    <p id="out"></p>
  `);
  const decider = engine((q, r, id) => {
    if (id === 'action') {
      if (r.state.stuckAction) return c => c?.kind === 'click' && c.target?.name === 'Real submit';
      return c => c?.kind === 'click' && c.target?.name === 'Broken submit';
    }
    if (id.startsWith('effect_')) return 'advance';
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => { await core.close(); await page.close(); });

  const result = await core.run('Submit the form.', {
    until: async p => (await p.locator('#out').textContent()) === 'DONE',
    maxSteps: 10,
    settleTimeoutMs: 200,
    timeoutMs: 8000,
  });

  assert.equal(result.status, 'complete');
  assert.equal(result.steps.length, 2);
});
