import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { JevBrowser, MemoryTrajectoryStore } from '../dist/index.js';
import { matchSemanticElement } from '../dist/trajectory.js';
import { capture, verifyTarget } from '../dist/observation.js';
import { engine, fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser?.close(); });

async function setup(t, html, mockEngine) {
  const page = await browser.newPage();
  await page.setContent(html);
  const core = new JevBrowser({ page, ...(mockEngine ? { engine: mockEngine } : {}) });
  t.after(async () => {
    await core.close();
    await page.close();
  });
  return { core, page };
}

const forbiddenEngine = {
  async decide() {
    throw new Error('Model call must not occur on deterministic local path');
  },
};

test('composed-tree: shadow buttons in table rows retain full row context and replay with zero model calls', async t => {
  const html = `<!doctype html><html><body>
    <table>
      <tbody>
        <tr id="r1">
          <td><price-badge data-label="Alpha Plan" data-price="$10"></price-badge></td>
          <td><row-actions data-row="Alpha Plan"></row-actions></td>
        </tr>
        <tr id="r2">
          <td><price-badge data-label="Beta Plan" data-price="$25"></price-badge></td>
          <td><row-actions data-row="Beta Plan"></row-actions></td>
        </tr>
      </tbody>
    </table>
    <p id="deleted">none</p>
    <script>
      class PriceBadge extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<span class="name"></span> <span class="price"></span>';
          root.querySelector('.name').textContent = this.dataset.label;
          root.querySelector('.price').textContent = this.dataset.price;
        }
      }
      class RowActions extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<div class="wrap"><button type="button">Delete</button></div>';
          root.querySelector('button').onclick = () => {
            document.getElementById('deleted').textContent = this.dataset.row;
          };
        }
      }
      customElements.define('price-badge', PriceBadge);
      customElements.define('row-actions', RowActions);
    </script>
  </body></html>`;

  const store = new MemoryTrajectoryStore();
  let modelCalls = 0;
  const mock = {
    async decide(request, opts) {
      modelCalls++;
      const inner = engine((_q, req, id) => {
        if (id.startsWith('effect_')) return 'commit';
        if (id === 'action') {
          const betaBtn = req.state.page.elements.find(
            el => el.role === 'button' && el.name === 'Delete' && el.context.includes('Beta Plan'),
          );
          return c => c?.kind === 'click' && (c?.target === betaBtn?.id || c?.target?.id === betaBtn?.id || c?.targetId === betaBtn?.id);
        }
        return '__none__';
      });
      return inner.decide(request, opts);
    },
  };

  const { core, page } = await setup(t, html, mock);
  const snap = await core.snapshot();
  const deleteButtons = snap.elements.filter(e => e.role === 'button' && e.name === 'Delete');
  assert.equal(deleteButtons.length, 2);
  assert.match(deleteButtons[0].context, /Alpha Plan/);
  assert.match(deleteButtons[0].context, /\$10/);
  assert.match(deleteButtons[1].context, /Beta Plan/);
  assert.match(deleteButtons[1].context, /\$25/);

  // Direct semantic matcher uniquely resolves the Beta Plan Delete button by row context.
  const matched = matchSemanticElement(snap, {
    frame: 0,
    role: 'button',
    name: 'Delete',
    tag: 'button',
    context: deleteButtons[1].context,
  });
  assert.equal(matched?.id, deleteButtons[1].id);

  // Run 1 records trajectory using mock model; Run 2 replays with zero model calls.
  const run1 = await core.run('Delete Beta Plan', {
    trajectory: store,
    until: async p => (await p.locator('#deleted').textContent()) === 'Beta Plan',
    settleTimeoutMs: 500,
    timeoutMs: 5000,
  });
  assert.equal(run1.status, 'complete');
  assert.equal(run1.replay?.hit, false);
  assert.ok(modelCalls > 0);

  const callsAfterRun1 = modelCalls;
  await page.locator('#deleted').evaluate(el => { el.textContent = 'none'; });
  const run2 = await core.run('Delete Beta Plan', {
    trajectory: store,
    until: async p => (await p.locator('#deleted').textContent()) === 'Beta Plan',
    settleTimeoutMs: 500,
    timeoutMs: 5000,
  });
  assert.equal(run2.status, 'complete');
  assert.equal(run2.replay?.hit, true);
  assert.equal(run2.usage.requests, 0);
  assert.equal(modelCalls, callsAfterRun1);
});

test('composed-tree: records and array extract() include nested shadow DOM, named/default slots, and fallback slots', async t => {
  const html = `<!doctype html><html><body>
    <section id="catalog">
      <product-card>
        <span slot="title">Starter</span>
        <span>$9/mo</span>
      </product-card>
      <product-card><span slot="title">Enterprise</span></product-card>
    </section>
    <script>
      class InnerBadge extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<em>Verified</em>';
        }
      }
      class ProductCard extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<article class="card"><h3><slot name="title"></slot></h3><p class="price"><slot>Custom pricing</slot></p><inner-badge></inner-badge></article>';
        }
      }
      customElements.define('inner-badge', InnerBadge);
      customElements.define('product-card', ProductCard);
    </script>
  </body></html>`;

  const extractEngine = {
    async decide(request) {
      const answers = Object.fromEntries(
        Object.entries(request.questions).map(([id, question]) => {
          const entries = Object.entries(question.criteria).filter(([k]) => k !== '__none__');
          let pick = entries[0]?.[0] ?? '__none__';
          if (question.instructions.includes('plan')) {
            pick = entries.find(([, c]) => ['Starter', 'Enterprise'].includes(c?.value))?.[0] ?? '__none__';
          } else if (question.instructions.includes('price')) {
            pick = entries.find(([, c]) => ['$9/mo', 'Custom pricing'].includes(c?.value))?.[0] ?? '__none__';
          } else if (question.instructions.includes('badge')) {
            pick = entries.find(([, c]) => c?.value === 'Verified')?.[0] ?? '__none__';
          }
          return [id, { choice: pick, confidence: 1 }];
        }),
      );
      return { answers, model: 'deterministic-composed-extract' };
    },
  };

  const { core } = await setup(t, html, extractEngine);
  const snap = await core.snapshot();
  assert.equal(snap.records.length, 2);
  assert.equal(snap.records[0].readOnly, true);
  assert.match(snap.records[0].context, /Starter/);
  assert.match(snap.records[0].context, /\$9\/mo/);
  assert.match(snap.records[0].context, /Verified/);
  assert.match(snap.records[1].context, /Enterprise/);
  assert.match(snap.records[1].context, /Custom pricing/);
  assert.match(snap.records[1].context, /Verified/);

  const recordTextSets = snap.records.map(r =>
    r.textIds.map(id => snap.texts.find(entry => entry.id === id)?.text),
  );
  assert.ok(recordTextSets[0].includes('Starter'));
  assert.ok(recordTextSets[0].includes('$9/mo'));
  assert.ok(recordTextSets[0].includes('Verified'));
  assert.ok(recordTextSets[1].includes('Enterprise'));
  assert.ok(recordTextSets[1].includes('Custom pricing'));
  assert.ok(recordTextSets[1].includes('Verified'));

  const extracted = await core.extract(
    'Extract all product cards',
    z.array(z.object({ plan: z.string(), price: z.string(), badge: z.string() })),
  );
  assert.deepEqual(extracted.data, [
    { plan: 'Starter', price: '$9/mo', badge: 'Verified' },
    { plan: 'Enterprise', price: 'Custom pricing', badge: 'Verified' },
  ]);
});

test('composed-tree: controls and text slotted under an [inert] shadow ancestor are excluded', async t => {
  const html = `<!doctype html><html><body>
    <inert-shell>
      <button id="blocked-btn">Blocked Action</button>
      <p id="blocked-txt">Blocked Secret Text</p>
    </inert-shell>
    <button id="active-btn">Active Action</button>
    <p id="active-txt">Active Visible Text</p>
    <script>
      class InertShell extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<div inert><slot></slot><button>Inner Inert Button</button></div>';
        }
      }
      customElements.define('inert-shell', InertShell);
    </script>
  </body></html>`;

  const { core } = await setup(t, html, forbiddenEngine);
  const snap = await core.snapshot();
  const names = snap.elements.map(e => e.name);
  const textValues = snap.texts.map(entry => entry.text);

  assert.ok(names.includes('Active Action'));
  assert.ok(!names.includes('Blocked Action'));
  assert.ok(!names.includes('Inner Inert Button'));
  assert.ok(textValues.includes('Active Visible Text'));
  assert.ok(!textValues.includes('Blocked Secret Text'));
});

test('composed-tree: distinct shadow forms receive unique deterministic formIds across observe() and verifyTarget()', async t => {
  const html = `<!doctype html><html><body>
    <form id="light-form"><label>Light <input name="light"></label></form>
    <shadow-form-host id="host-a"></shadow-form-host>
    <shadow-form-host id="host-b"></shadow-form-host>
    <script>
      class ShadowFormHost extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<form><label>Field <input name="f"></label><button type="submit">Go</button></form>';
        }
      }
      customElements.define('shadow-form-host', ShadowFormHost);
    </script>
  </body></html>`;

  const { page } = await setup(t, html, forbiddenEngine);
  const captured = await capture(page, { maxElements: 50, maxTexts: 50 });
  t.after(async () => { await captured.dispose(); });

  const inputs = captured.data.elements.filter(e => e.tag === 'input');
  assert.equal(inputs.length, 3);
  assert.equal(inputs[0].formId, '0:form0');
  assert.ok(inputs[1].formId && inputs[1].formId !== '0:form-1');
  assert.ok(inputs[2].formId && inputs[2].formId !== '0:form-1');
  assert.notEqual(inputs[1].formId, inputs[2].formId);
  assert.notEqual(inputs[1].formId, inputs[0].formId);

  // Re-capturing produces identical deterministic formIds and verifyTarget succeeds for each shadow input.
  const captured2 = await capture(page, { maxElements: 50, maxTexts: 50 });
  t.after(async () => { await captured2.dispose(); });
  const inputs2 = captured2.data.elements.filter(e => e.tag === 'input');
  assert.deepEqual(
    inputs2.map(i => i.formId),
    inputs.map(i => i.formId),
  );
  for (const el of inputs) {
    const ref = captured.refs.get(el.id);
    assert.ok(ref);
    await verifyTarget(ref);
  }
});

test('composed-tree: scoped snapshot(), scoped assertSemantic(), shadow aria-busy, and contextText value exclusion', async t => {
  const html = `<!doctype html><html><body>
    <panel-shell id="panel">
      <button id="slotted-btn">Slotted Save</button>
      <p id="slotted-status">Slotted Ready</p>
      <input id="slotted-secret" value="DO_NOT_LEAK_INTO_CONTEXT">
    </panel-shell>
    <p id="outside-status">Outside Text</p>
    <busy-indicator id="busy-host"></busy-indicator>
    <script>
      class PanelShell extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<section id="inner-scope"><h2>Panel Heading</h2><div role="row"><span>Row Label</span><slot></slot></div></section>';
        }
      }
      class BusyIndicator extends HTMLElement {
        connectedCallback() {
          const root = this.attachShadow({ mode: 'open' });
          root.innerHTML = '<div aria-busy="true">Loading...</div>';
        }
      }
      customElements.define('panel-shell', PanelShell);
      customElements.define('busy-indicator', BusyIndicator);
    </script>
  </body></html>`;

  const { core, page } = await setup(t, html, forbiddenEngine);

  // Scoped snapshot on a shadow container wrapping <slot> includes slotted light DOM descendants and excludes outside nodes.
  const scopedSnap = await core.snapshot({ scope: '#panel #inner-scope' });
  assert.equal(scopedSnap.busy, true);
  assert.ok(scopedSnap.elements.some(e => e.name === 'Slotted Save'));
  assert.ok(scopedSnap.texts.some(entry => entry.text === 'Slotted Ready'));
  assert.ok(!scopedSnap.texts.some(entry => entry.text === 'Outside Text'));

  // contextText crosses shadow + slot while excluding slotted input values.
  const slottedBtn = scopedSnap.elements.find(e => e.name === 'Slotted Save');
  assert.ok(slottedBtn);
  assert.match(slottedBtn.context, /Row Label/);
  assert.ok(!slottedBtn.context.includes('DO_NOT_LEAK_INTO_CONTEXT'));

  // Scoped assertSemantic validates slotted light DOM elements inside the shadow scope and rejects outside elements.
  const ok = await core.assertSemantic(
    { actual: { locator: page.locator('#slotted-status'), property: 'text' }, expected: 'Slotted Ready' },
    { scope: '#panel #inner-scope' },
  );
  assert.equal(ok.status, 'passed');
  assert.equal(ok.freshness, 'verified');
  assert.equal(ok.usage.requests, 0);

  await assert.rejects(
    core.assertSemantic(
      { actual: { locator: page.locator('#outside-status'), property: 'text' }, expected: 'Outside Text' },
      { scope: '#panel #inner-scope' },
    ),
    { code: 'SEMANTIC_NO_MATCH' },
  );

  // Removing shadow aria-busy clears snapshot().busy.
  await page.locator('#busy-host').evaluate(host => {
    host.shadowRoot.querySelector('[aria-busy]').removeAttribute('aria-busy');
  });
  const idleSnap = await core.snapshot({ scope: '#panel #inner-scope' });
  assert.equal(idleSnap.busy, false);

  // progressChanged detects mutations to slotted content under a shadow scopedRoot.
  const before = await core.snapshot({ scope: '#panel #inner-scope' });
  const beforeCaptured = await capture(page, { maxElements: 50, maxTexts: 50, scope: '#panel #inner-scope' });
  t.after(async () => { await beforeCaptured.dispose(); });
  await page.locator('#slotted-status').evaluate(el => { el.textContent = 'Slotted Updated'; });
  const afterCaptured = await capture(page, { maxElements: 50, maxTexts: 50, scope: '#panel #inner-scope' });
  t.after(async () => { await afterCaptured.dispose(); });
  assert.notEqual(beforeCaptured.changeKeys[0], afterCaptured.changeKeys[0]);
  assert.ok(before.texts.some(entry => entry.text === 'Slotted Ready'));
});
