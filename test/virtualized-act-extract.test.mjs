import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { JevBrowser } from '../dist/index.js';
import { parseCommand } from '../dist/commands.js';
import { engine, fixtureBrowser, httpServer, select } from './helpers.mjs';

function recyclingListHtml() {
  return `<!doctype html><html><head><style>
    #scroller { height: 240px; overflow-y: auto; border: 1px solid #ccc; position: relative; }
    #spacer { height: 4000px; position: relative; }
    .row { position: absolute; left: 0; right: 0; height: 40px; display: flex; align-items: center; gap: 12px; padding: 0 8px; box-sizing: border-box; }
  </style></head><body>
    <h1>In-Place Recycling List</h1>
    <div id="scroller" role="list" aria-setsize="100"><div id="spacer"></div></div>
    <script>
      window.__clicks = [];
      const scroller = document.getElementById('scroller');
      const spacer = document.getElementById('spacer');
      const pool = [];
      for (let slot = 0; slot < 10; slot++) {
        const row = document.createElement('div');
        row.className = 'row';
        row.setAttribute('role', 'listitem');
        const label = document.createElement('span');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Delete';
        btn.addEventListener('click', () => window.__clicks.push(row.dataset.item));
        row.append(label, btn);
        spacer.appendChild(row);
        pool.push({ row, label });
      }
      function render(offset) {
        for (let slot = 0; slot < pool.length; slot++) {
          const itemNum = offset + slot + 1;
          const entry = pool[slot];
          entry.row.dataset.item = 'Item #' + itemNum;
          entry.row.setAttribute('aria-posinset', String(itemNum));
          entry.row.setAttribute('aria-setsize', '100');
          entry.row.style.top = ((offset + slot) * 40) + 'px';
          entry.label.textContent = 'Item #' + itemNum;
        }
      }
      render(0);
      scroller.addEventListener('scroll', () => {
        // Simulate aggressive in-place DOM recycling: slot 7 (Item #8) is recycled to Item #53.
        if (scroller.scrollTop > 0) render(45);
      });
    </script>
  </body></html>`;
}

function unmountRemountHtml(mode) {
  return `<!doctype html><html><head><style>
    #scroller { height: 240px; overflow-y: auto; border: 1px solid #ccc; position: relative; }
    #spacer { height: 4000px; position: relative; }
    .row { position: absolute; left: 0; right: 0; height: 40px; display: flex; align-items: center; gap: 12px; padding: 0 8px; box-sizing: border-box; }
  </style></head><body>
    <h1>Unmount Remount List (${mode})</h1>
    <div id="scroller" role="list" aria-setsize="100"><div id="spacer"></div></div>
    <script>
      window.__clicks = [];
      const mode = ${JSON.stringify(mode)};
      const scroller = document.getElementById('scroller');
      const spacer = document.getElementById('spacer');
      function render(startIndex) {
        spacer.innerHTML = '';
        for (let i = 0; i < 10; i++) {
          const itemNum = startIndex + i + 1;
          const row = document.createElement('div');
          row.className = 'row';
          row.setAttribute('role', 'listitem');
          row.setAttribute('aria-posinset', String(itemNum));
          row.setAttribute('aria-setsize', '100');
          row.style.top = ((startIndex + i) * 40) + 'px';
          const label = document.createElement('span');
          label.textContent = 'Item #' + itemNum;
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = 'Delete';
          btn.addEventListener('click', () => window.__clicks.push('Item #' + itemNum));
          row.append(label, btn);
          spacer.appendChild(row);
        }
      }
      render(0);
      let scrolledOnce = false;
      scroller.addEventListener('scroll', () => {
        if (scroller.scrollTop > 0 && !scrolledOnce) {
          scrolledOnce = true;
          // remount: unmounts old Item #8 node and mounts a brand-new Item #8 node (startIndex=2 -> items 3..12).
          // vanish: unmounts Item #8 completely (startIndex=40 -> items 41..50).
          render(mode === 'remount' ? 2 : 40);
        }
      });
    </script>
  </body></html>`;
}

function belowFoldHtml() {
  return `<!doctype html><html><body>
    <h1>Standard Long Page</h1>
    <div style="height: 1800px">Spacer</div>
    <button id="confirm" type="button" onclick="window.__confirmed = true">Confirm Order</button>
  </body></html>`;
}

function virtualProductsHtml({ total = 50, infinite = false } = {}) {
  return `<!doctype html><html><head><style>
    #scroller { height: 320px; overflow-y: auto; border: 1px solid #ccc; position: relative; }
    #spacer { height: ${total * 40}px; position: relative; }
    .product { position: absolute; left: 0; right: 0; height: 40px; display: flex; align-items: center; gap: 16px; padding: 0 8px; box-sizing: border-box; }
  </style></head><body>
    <h1>Product Catalog</h1>
    <div id="scroller" role="list" aria-setsize="${infinite ? -1 : total}"><div id="spacer"></div></div>
    <script>
      let total = ${total};
      const infinite = ${JSON.stringify(infinite)};
      const rowHeight = 40;
      const visibleCount = 8;
      const scroller = document.getElementById('scroller');
      const spacer = document.getElementById('spacer');
      function render() {
        const start = Math.max(0, Math.min(total - visibleCount, Math.floor(scroller.scrollTop / rowHeight)));
        const end = Math.min(total, start + visibleCount);
        spacer.innerHTML = '';
        for (let i = start; i < end; i++) {
          const num = i + 1;
          const row = document.createElement('div');
          row.className = 'product';
          row.setAttribute('role', 'listitem');
          row.setAttribute('aria-posinset', String(num));
          row.setAttribute('aria-setsize', infinite ? '-1' : String(total));
          row.style.top = (i * rowHeight) + 'px';
          const name = document.createElement('span');
          name.textContent = 'Product #' + num;
          const price = document.createElement('span');
          price.textContent = '$' + num;
          row.append(name, price);
          spacer.appendChild(row);
        }
      }
      render();
      scroller.addEventListener('scroll', () => {
        if (infinite && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 80) {
          total += 20;
          spacer.style.height = (total * rowHeight) + 'px';
        }
        render();
      });
    </script>
  </body></html>`;
}

function normalScrollableListHtml() {
  const items = Array.from({ length: 15 }, (_, i) => `<li style="height:40px">Row #${i + 1}</li>`).join('');
  return `<!doctype html><html><body>
    <h1>Normal Scrollable List</h1>
    <div id="scroller" style="height: 200px; overflow-y: auto; border: 1px solid #ccc;">
      <ul style="margin:0; padding:0; list-style:none">${items}</ul>
    </div>
  </body></html>`;
}

test('pre-scroll target re-verification and bounded virtualized extraction', async t => {
  const server = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/recycling') res.end(recyclingListHtml());
    else if (req.url === '/remount') res.end(unmountRemountHtml('remount'));
    else if (req.url === '/vanish') res.end(unmountRemountHtml('vanish'));
    else if (req.url === '/below-fold') res.end(belowFoldHtml());
    else if (req.url === '/products') res.end(virtualProductsHtml({ total: 50 }));
    else if (req.url === '/infinite') res.end(virtualProductsHtml({ total: 50, infinite: true }));
    else if (req.url === '/normal-scroll') res.end(normalScrollableListHtml());
    else { res.statusCode = 404; res.end('not found'); }
  });
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const page = await context.newPage();

  try {
    await t.test('Case A: in-place DOM recycling never clicks Item #53 when targeting Item #8', async () => {
      const core = new JevBrowser({
        page,
        engine: select(c => c.kind === 'click' && c.target?.name === 'Delete' && c.target?.context?.includes('Item #8')),
      });
      try {
        await core.goto(`${server.url}/recycling`);
        await assert.rejects(
          core.act('Click Delete on Item #8'),
          err => err.code === 'STALE_TARGET',
        );
        const clicks = await page.evaluate(() => window.__clicks);
        assert.deepEqual(clicks, [], 'zero clicks must be dispatched when DOM node recycles to Item #53');

        // Native ref click must also fail closed with STALE_TARGET and zero clicks.
        await core.goto(`${server.url}/recycling`);
        const snap = await core.snapshot();
        const item8Btn = snap.elements.find(el => el.name === 'Delete' && el.context.includes('Item #8'));
        assert.ok(item8Btn, 'Item #8 Delete button should be observed in overscan');
        await assert.rejects(
          core.native({ command: 'click', ref: item8Btn.id }),
          err => err.code === 'STALE_TARGET',
        );
        assert.deepEqual(await page.evaluate(() => window.__clicks), []);
      } finally {
        await core.close();
      }
    });

    await t.test('Case B: unmount-and-remount re-binds uniquely to Item #8 or fails closed with STALE_TARGET', async () => {
      const core = new JevBrowser({
        page,
        engine: select(c => c.kind === 'click' && c.target?.name === 'Delete' && c.target?.context?.includes('Item #8')),
      });
      try {
        await core.goto(`${server.url}/remount`);
        const result = await core.act('Click Delete on Item #8');
        assert.equal(result.status, 'executed');
        assert.deepEqual(await page.evaluate(() => window.__clicks), ['Item #8']);

        await core.goto(`${server.url}/vanish`);
        await assert.rejects(
          core.act('Click Delete on Item #8'),
          err => err.code === 'STALE_TARGET',
        );
        assert.deepEqual(await page.evaluate(() => window.__clicks), []);
      } finally {
        await core.close();
      }
    });

    await t.test('standard below-the-fold page action still succeeds', async () => {
      const core = new JevBrowser({
        page,
        engine: select(c => c.kind === 'click' && c.target?.name === 'Confirm Order'),
      });
      try {
        await core.goto(`${server.url}/below-fold`);
        const result = await core.act('Click Confirm Order');
        assert.equal(result.status, 'executed');
        assert.equal(await page.evaluate(() => window.__confirmed), true);
      } finally {
        await core.close();
      }
    });

    await t.test('snapshot reports recordInventoryComplete: false on virtualized lists and true on normal scrollable lists', async () => {
      const core = new JevBrowser({ page, engine: select(() => false) });
      try {
        await core.goto(`${server.url}/products`);
        const virtualSnap = await core.snapshot();
        assert.equal(virtualSnap.records.length, 8);
        assert.equal(virtualSnap.recordInventoryComplete, false);

        await core.goto(`${server.url}/normal-scroll`);
        const normalSnap = await core.snapshot();
        assert.equal(normalSnap.records.length, 15);
        assert.equal(normalSnap.recordInventoryComplete, true);
      } finally {
        await core.close();
      }
    });

    await t.test('extract collects all 50 virtualized items and off-viewport Product #25 while restoring scrollTop', async () => {
      const productEngine = engine(question => {
        if (question.criteria.include) return 'include';
        if (question.instructions.includes('field "name"')) {
          return candidate => typeof candidate?.text === 'string' && candidate.text.startsWith('Product #');
        }
        if (question.instructions.includes('field "price"')) {
          return candidate => typeof candidate?.text === 'string' && candidate.text.startsWith('$');
        }
        return '__none__';
      });
      const core = new JevBrowser({ page, engine: productEngine });
      try {
        await core.goto(`${server.url}/products`);
        await page.evaluate(() => { document.getElementById('scroller').scrollTop = 120; });
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))));

        const all = await core.extract(
          'Read all 50 products',
          z.array(z.object({ name: z.string(), price: z.string() })),
        );
        assert.equal(all.data.length, 50);
        assert.equal(all.data[0].name, 'Product #1');
        assert.equal(all.data[24].name, 'Product #25');
        assert.equal(all.data[24].price, '$25');
        assert.equal(all.data[49].name, 'Product #50');
        assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollTop), 120);
      } finally {
        await core.close();
      }

      const item25Engine = engine(question => {
        if (question.instructions.includes('field "name"')) {
          return candidate => candidate?.text === 'Product #25';
        }
        if (question.instructions.includes('field "price"')) {
          return candidate => candidate?.text === '$25' && candidate?.context?.includes('Product #25');
        }
        return '__none__';
      });
      const singleCore = new JevBrowser({ page, engine: item25Engine });
      try {
        const single = await singleCore.extract(
          'Read Product #25 name and price',
          z.object({ name: z.string(), price: z.string() }),
        );
        assert.deepEqual(single.data, { name: 'Product #25', price: '$25' });
        assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollTop), 120);
      } finally {
        await singleCore.close();
      }
    });

    await t.test('extract fails closed with OBSERVATION_LIMIT when scroll budget is exceeded unless allowPartialInventory is true', async () => {
      const productEngine = engine(question => {
        if (question.criteria.include) return 'include';
        if (question.instructions.includes('field "name"')) {
          return candidate => typeof candidate?.text === 'string' && candidate.text.startsWith('Product #');
        }
        return '__none__';
      });
      const core = new JevBrowser({ page, engine: productEngine });
      try {
        await core.goto(`${server.url}/products`);
        await page.evaluate(() => { document.getElementById('scroller').scrollTop = 80; });
        await assert.rejects(
          core.extract('Read all products', z.array(z.object({ name: z.string() })), { maxScrollSteps: 2 }),
          err => err.code === 'OBSERVATION_LIMIT',
        );
        assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollTop), 80);

        const partial = await core.extract(
          'Read available products',
          z.array(z.object({ name: z.string() })),
          { maxScrollSteps: 2, allowPartialInventory: true },
        );
        assert.ok(partial.data.length > 8 && partial.data.length < 50, `expected partial count, got ${partial.data.length}`);
        assert.equal(await page.evaluate(() => document.getElementById('scroller').scrollTop), 80);

        await core.goto(`${server.url}/infinite`);
        await assert.rejects(
          core.extract('Read infinite feed', z.array(z.object({ name: z.string() })), { maxScrollSteps: 3 }),
          err => err.code === 'OBSERVATION_LIMIT',
        );
      } finally {
        await core.close();
      }
    });

    await t.test('commandSchemas.extract accepts virtualized extraction options', () => {
      const parsed = parseCommand({
        command: 'extract',
        instruction: 'Read rows',
        schema: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
        collectVirtualized: true,
        maxScrollSteps: 10,
        allowPartialInventory: true,
      });
      assert.equal(parsed.command, 'extract');
      assert.equal(parsed.collectVirtualized, true);
      assert.equal(parsed.maxScrollSteps, 10);
      assert.equal(parsed.allowPartialInventory, true);
    });
  } finally {
    await context.close();
    await browser.close();
    await server.close();
  }
});
