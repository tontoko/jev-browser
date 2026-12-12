import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { actionCandidates } from '../dist/actions.js';
import { JevBrowser, MemoryTrajectoryStore } from '../dist/index.js';
import { engine, fixtureBrowser, httpServer } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

const OPTIONS = [
  { code: 'piano', label: 'Piano' },
  { code: 'gamba', label: 'Viola da gamba' },
  { code: 'violin', label: 'Violin' },
];

function countingEngine() {
  let calls = 0;
  const inner = engine((q, r, id) => {
    if (id.startsWith('bind_')) {
      const input = r.state.inputs.find(item => q.instructions.includes(JSON.stringify(item.path)));
      const wanted = input?.path === '/student' ? 'Student name' : 'Instrument';
      const matches = r.state.page.elements.filter(el => el.name === wanted);
      return matches.length === 1 && Object.hasOwn(q.criteria, matches[0].id) ? matches[0].id : '__none__';
    }
    if (id.startsWith('effect_')) return r.state.actions[id.slice(7)]?.target?.name === 'Save booking' ? 'commit' : 'advance';
    if (id === 'action') return c => c?.kind === 'click' && c.target?.name === 'Save booking';
    if (id === 'completion') return 'complete';
    return '__none__';
  });
  return {
    get calls() {
      return calls;
    },
    decide(request, opts) {
      calls++;
      return inner.decide(request, opts);
    },
  };
}

async function comboboxFixture(
  t,
  {
    variant = 'readonly',
    popoverWrapper = false,
    shadowPortal = false,
    ariaOwnsFallback = false,
    chevron = false,
    decoy = false,
    duplicate = false,
    delayMs = 0,
  } = {},
) {
  const saved = [];
  const options = duplicate ? [...OPTIONS, { code: 'gamba-dup', label: 'Viola da gamba' }] : OPTIONS;
  const html = `<!doctype html>
<html><body>
  <h1>Booking</h1>
  <form id="booking-form" aria-label="Booking form">
    <label>Student name <input name="student" required autocomplete="off"></label>
    <div id="combo-host"></div>
    <input type="hidden" name="instrument" id="instrument-code">
    <button type="submit">Save booking</button>
  </form>
  <p id="result"></p>
  <script>
    const options = ${JSON.stringify(options)};
    const variant = ${JSON.stringify(variant)};
    const popoverWrapper = ${JSON.stringify(popoverWrapper)};
    const shadowPortal = ${JSON.stringify(shadowPortal)};
    const ariaOwnsFallback = ${JSON.stringify(ariaOwnsFallback)};
    const chevron = ${JSON.stringify(chevron)};
    const decoy = ${JSON.stringify(decoy)};
    const delayMs = ${JSON.stringify(delayMs)};

    const host = document.getElementById('combo-host');
    const mount = shadowPortal ? host.attachShadow({ mode: 'open' }) : host;

    const label = document.createElement('label');
    label.id = 'inst-label';
    label.textContent = 'Instrument';
    mount.append(label);

    const popupId = 'inst-popup';
    let combo;
    if (variant === 'readonly' || variant === 'editable') {
      combo = document.createElement('input');
      combo.type = 'text';
      if (variant === 'readonly') combo.readOnly = true;
      combo.autocomplete = 'off';
    } else {
      combo = document.createElement('button');
      combo.type = 'button';
      combo.innerHTML = chevron
        ? '  <span class="label">Choose instrument</span> <span aria-hidden="true">▼</span>  '
        : 'Choose instrument';
    }
    combo.id = 'inst-combo';
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-labelledby', 'inst-label');
    combo.setAttribute('aria-expanded', 'false');
    if (ariaOwnsFallback) {
      combo.setAttribute('aria-controls', '');
      combo.setAttribute('aria-owns', popupId);
    } else {
      combo.setAttribute('aria-controls', popupId);
    }
    mount.append(combo);

    const container = document.createElement('div');
    container.id = popupId;
    container.hidden = true;
    let listbox;
    if (popoverWrapper) {
      container.className = 'popover-wrapper';
      const inner = document.createElement('div');
      inner.className = 'popover-paper';
      listbox = document.createElement('div');
      listbox.setAttribute('role', 'listbox');
      inner.append(listbox);
      container.append(inner);
    } else {
      container.setAttribute('role', 'listbox');
      listbox = container;
    }
    document.body.append(container);

    if (decoy) {
      const decoyBox = document.createElement('div');
      decoyBox.setAttribute('role', 'listbox');
      for (const choice of options) {
        const opt = document.createElement('div');
        opt.setAttribute('role', 'option');
        opt.textContent = choice.label;
        opt.onclick = () => { window.decoyClicked = true; };
        decoyBox.append(opt);
      }
      document.body.prepend(decoyBox);
    }

    function setDisplay(text) {
      if (combo.tagName === 'INPUT') {
        combo.value = chevron ? '  ' + text + '  ' : text;
      } else if (chevron) {
        combo.innerHTML = '  <span class="label">' + text + '</span>\\n  <span aria-hidden="true">▼</span>  ';
      } else {
        combo.textContent = text;
      }
    }

    let gen = 0;
    function openPopup() {
      const token = ++gen;
      combo.setAttribute('aria-expanded', 'true');
      container.hidden = false;
      listbox.replaceChildren();
      const render = () => {
        if (token !== gen) return;
        const query = variant === 'editable' ? combo.value.toLowerCase().trim() : '';
        for (const choice of options.filter(c => !query || c.label.toLowerCase().includes(query))) {
          const opt = document.createElement('div');
          opt.setAttribute('role', 'option');
          opt.textContent = choice.label;
          opt.onclick = () => {
            document.getElementById('instrument-code').value = choice.code;
            setDisplay(choice.label);
            container.hidden = true;
            combo.setAttribute('aria-expanded', 'false');
          };
          listbox.append(opt);
        }
      };
      if (delayMs > 0) setTimeout(render, delayMs);
      else render();
    }

    if (variant === 'editable') {
      combo.oninput = openPopup;
      combo.onclick = () => { if (combo.getAttribute('aria-expanded') !== 'true') openPopup(); };
    } else {
      combo.onclick = openPopup;
    }

    document.getElementById('booking-form').onsubmit = async e => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = { student: fd.get('student'), instrument: fd.get('instrument') };
      const res = await fetch('/save', { method: 'POST', body: JSON.stringify(body) });
      const data = await res.json();
      document.getElementById('result').textContent = 'SAVED:' + data.student + ':' + data.instrument;
    };
  </script>
</body></html>`;

  const service = await httpServer(async (req, res) => {
    if (req.url === '/save' && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      saved.push(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(html);
  });

  const page = await browser.newPage();
  const decider = countingEngine();
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
    await service.close();
  });
  await page.goto(service.url);
  return { core, page, url: service.url, saved, decider };
}

test('actionCandidates emits click and press Enter for readonly combobox inputs, not ordinary readonly inputs', () => {
  const base = {
    frame: 0,
    context: '',
    tag: 'input',
    inputType: 'text',
    disabled: false,
    readOnly: true,
    fillable: true,
  };
  const snapshot = {
    id: 'snap-1',
    url: 'http://127.0.0.1/form',
    title: 'Form',
    elements: [
      { ...base, id: 'r1_e0_0', role: 'combobox', name: 'Instrument' },
      { ...base, id: 'r1_e0_1', role: 'textbox', name: 'Readonly note' },
    ],
    texts: [],
    records: [],
    truncated: false,
    truncatedElements: false,
    truncatedTexts: false,
    scroll: { y: 0, maxY: 0, height: 600 },
  };
  const candidates = [...actionCandidates(snapshot, { instrument: 'Piano' }, 50).values()];
  const comboKinds = candidates.filter(a => a.target?.id === 'r1_e0_0').map(a => `${a.kind}:${a.key ?? ''}`);
  const plainKinds = candidates.filter(a => a.target?.id === 'r1_e0_1').map(a => `${a.kind}:${a.key ?? ''}`);
  assert.deepEqual(comboKinds, ['click:', 'press:Enter']);
  assert.deepEqual(plainKinds, ['press:Enter']);
});

test('automates readonly input combobox, popover wrapper, Shadow DOM portal, aria-owns fallback, and chevron button', async t => {
  const cases = [
    { name: 'readonly input', opts: { variant: 'readonly', decoy: true } },
    { name: 'popover wrapper', opts: { variant: 'button', popoverWrapper: true, decoy: true } },
    { name: 'shadow DOM portal', opts: { variant: 'button', shadowPortal: true, decoy: true } },
    { name: 'aria-controls="" fallback to aria-owns', opts: { variant: 'button', ariaOwnsFallback: true, decoy: true } },
    { name: 'button with aria-hidden chevron and whitespace', opts: { variant: 'button', chevron: true, popoverWrapper: true } },
  ];

  for (const tc of cases) {
    await t.test(tc.name, async sub => {
      const f = await comboboxFixture(sub, tc.opts);
      const result = await f.core.run('Fill student name, select instrument, and save booking.', {
        values: { student: 'Alice', instrument: 'Viola da gamba' },
        until: async p => (await p.locator('#result').textContent()) === 'SAVED:Alice:gamba',
        settleTimeoutMs: 500,
        timeoutMs: 8000,
      });
      assert.equal(result.status, 'complete', JSON.stringify(result));
      assert.deepEqual(f.saved, [{ student: 'Alice', instrument: 'gamba' }]);
      assert.equal(await f.page.evaluate(() => window.decoyClicked === true), false);
    });
  }
});

test('popover wrapper still rejects duplicate matching options with AMBIGUOUS_SELECTION', async t => {
  const f = await comboboxFixture(t, { variant: 'button', popoverWrapper: true, duplicate: true });
  await assert.rejects(
    f.core.run('Fill student name, select instrument, and save booking.', {
      values: { student: 'Alice', instrument: 'Viola da gamba' },
      until: async p => (await p.locator('#result').textContent()) === 'SAVED:Alice:gamba',
      settleTimeoutMs: 250,
      timeoutMs: 5000,
    }),
    { code: 'AMBIGUOUS_SELECTION' },
  );
  assert.equal(f.saved.length, 0);
});

test('trajectory replay succeeds with zero LLM calls for identical and changed combobox option values', async t => {
  for (const cfg of [
    { name: 'button combobox with chevron, popover wrapper, and decoy', opts: { variant: 'button', chevron: true, popoverWrapper: true, decoy: true } },
    { name: 'readonly input combobox with aria-owns fallback', opts: { variant: 'readonly', ariaOwnsFallback: true, decoy: true } },
    { name: 'editable combobox with async options', opts: { variant: 'editable', delayMs: 40, decoy: true } },
  ]) {
    await t.test(cfg.name, async sub => {
      const store = new MemoryTrajectoryStore();
      const f = await comboboxFixture(sub, cfg.opts);
      const instruction = 'Fill student name, select instrument, and save booking.';

      // Run 1: cold run records trajectory
      const run1 = await f.core.run(instruction, {
        values: { student: 'Alice', instrument: 'Viola da gamba' },
        trajectory: store,
        until: async p => (await p.locator('#result').textContent()) === 'SAVED:Alice:gamba',
        settleTimeoutMs: 800,
        timeoutMs: 8000,
      });
      assert.equal(run1.status, 'complete', JSON.stringify(run1));
      assert.equal(run1.replay?.hit, false);
      assert.ok(f.decider.calls > 0);
      const callsAfterRun1 = f.decider.calls;

      // Run 2: warm replay with identical option value -> zero LLM calls
      await f.page.goto(f.url);
      const run2 = await f.core.run(instruction, {
        values: { student: 'Bob', instrument: 'Viola da gamba' },
        trajectory: store,
        until: async p => (await p.locator('#result').textContent()) === 'SAVED:Bob:gamba',
        settleTimeoutMs: 800,
        timeoutMs: 8000,
      });
      assert.equal(run2.status, 'complete', JSON.stringify(run2));
      assert.equal(run2.replay?.hit, true);
      assert.equal(run2.usage?.requests, 0);
      assert.equal(f.decider.calls, callsAfterRun1, 'Run 2 must make zero LLM calls');
      assert.equal(await f.page.evaluate(() => window.decoyClicked === true), false);

      // Run 3: warm replay with CHANGED option value -> zero LLM calls
      await f.page.goto(f.url);
      const run3 = await f.core.run(instruction, {
        values: { student: 'Carol', instrument: 'Piano' },
        trajectory: store,
        until: async p => (await p.locator('#result').textContent()) === 'SAVED:Carol:piano',
        settleTimeoutMs: 800,
        timeoutMs: 8000,
      });
      assert.equal(run3.status, 'complete', JSON.stringify(run3));
      assert.equal(run3.replay?.hit, true);
      assert.equal(run3.usage?.requests, 0);
      assert.equal(f.decider.calls, callsAfterRun1, 'Run 3 must make zero LLM calls');
      assert.equal(await f.page.evaluate(() => window.decoyClicked === true), false);
      assert.deepEqual(f.saved, [
        { student: 'Alice', instrument: 'gamba' },
        { student: 'Bob', instrument: 'gamba' },
        { student: 'Carol', instrument: 'piano' },
      ]);
    });
  }
});
