import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { JevBrowser, matchesAllowedDomain } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { fixtureBrowser } from './helpers.mjs';

async function connectMcp(t, core, options = {}) {
  const server = createMcpServer(core, options);
  const client = new Client({ name: 'next-gen-opt', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st);
  await client.connect(ct);
  return { client, tools: (await client.listTools()).tools };
}

test('matchesAllowedDomain supports exact hosts and *.domain.tld wildcards', () => {
  assert.equal(matchesAllowedDomain('https://example.com/a', ['example.com']), true);
  assert.equal(matchesAllowedDomain('https://sub.example.com/a', ['example.com']), false);
  assert.equal(matchesAllowedDomain('https://sub.example.com/a', ['*.example.com']), true);
  assert.equal(matchesAllowedDomain('https://example.com/a', ['*.example.com']), true);
  assert.equal(matchesAllowedDomain('https://evil-example.com/a', ['*.example.com']), false);
  assert.equal(matchesAllowedDomain('http://127.0.0.1:8080/test', ['127.0.0.1']), true);
});

test('compact format cuts snapshot/diff/find_elements payload size dramatically while keeping live refs', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <main>
      <h1>Compact Test</h1>
      <form>
        <input id="email" name="email" type="email" required aria-label="Email Address" />
        <button id="btn" type="button" onclick="this.textContent='Done'">Save Profile</button>
      </form>
      <p>Welcome to the compact snapshot test page.</p>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  const jsonSnap = await client.callTool({ name: 'browser_snapshot', arguments: { format: 'json' } });
  const compactSnap = await client.callTool({ name: 'browser_snapshot', arguments: { format: 'compact' } });
  assert.notEqual(jsonSnap.isError, true);
  assert.notEqual(compactSnap.isError, true);
  const jsonLen = jsonSnap.content[0].text.length;
  const compactLen = compactSnap.content[0].text.length;
  assert.ok(compactLen < jsonLen * 0.6, `Expected compact (${compactLen}) < 60% of json (${jsonLen})`);
  assert.match(compactSnap.structuredContent.compact, /@r[a-f0-9]+_e0_\d+ button "Save Profile"/);

  // Extract live ref from compact snapshot and click it
  const refMatch = compactSnap.structuredContent.compact.match(/@(r[a-f0-9]+_e0_\d+) button "Save Profile"/);
  assert.ok(refMatch, 'Live ref must appear in compact output');
  const clickRes = await client.callTool({ name: 'browser_click', arguments: { ref: refMatch[1] } });
  assert.notEqual(clickRes.isError, true);

  const diffCompact = await client.callTool({ name: 'browser_snapshot_diff', arguments: { format: 'compact' } });
  assert.notEqual(diffCompact.isError, true);
  assert.match(diffCompact.structuredContent.compact, /Done/);

  const findCompact = await client.callTool({ name: 'browser_find_elements', arguments: { role: 'textbox', format: 'compact' } });
  assert.notEqual(findCompact.isError, true);
  assert.match(findCompact.structuredContent.compact, /Email Address/);
});

test('compact snapshot deduplicates control text and matching name= flags; compact diff reports readOnly and skips href URLs', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <main>
      <h1>Account Settings</h1>
      <form>
        <label for="fn">First Name</label>
        <input id="fn" name="first_name" type="text" />
        <label for="aid">Account ID</label>
        <input id="aid" name="account-id" type="text" value="ACC-42" />
        <input id="em" name="user_email" type="email" aria-label="Contact Email" />
        <button id="save" type="button">Save Changes</button>
      </form>
      <p id="status">All fields editable.</p>
      <table>
        <tbody>
          <tr><td><a id="link1" href="https://example.test/items/1">Item One</a></td></tr>
          <tr><td><a id="link2" href="https://example.test/items/2">Item Two</a></td></tr>
        </tbody>
      </table>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  // Initial compact snapshot omits matching name= flags and deduplicates control labels from ## Text
  const snap = await client.callTool({ name: 'browser_snapshot', arguments: { format: 'compact' } });
  assert.notEqual(snap.isError, true);
  const compactSnap = snap.structuredContent.compact;
  assert.match(compactSnap, /@r[a-f0-9]+_e0_\d+ textbox "First Name"/);
  assert.equal(compactSnap.includes('name=first_name'), false, 'matching name=first_name should be omitted');
  assert.equal(compactSnap.includes('name=account-id'), false, 'matching name=account-id should be omitted');
  assert.equal(compactSnap.includes('name=user_email'), true, 'non-matching name=user_email should be kept');
  const textSection = compactSnap.split('## Text\n')[1] ?? '';
  assert.ok(textSection.includes('All fields editable.'), 'non-duplicate paragraph must appear in ## Text');
  assert.equal(textSection.includes('Save Changes'), false, 'button label must not duplicate in ## Text');
  assert.equal(textSection.includes('Item One'), false, 'link label must not duplicate in ## Text');

  // Initial compact diff emits zero raw href URLs
  const diffInit = await client.callTool({ name: 'browser_snapshot_diff', arguments: { format: 'compact' } });
  assert.notEqual(diffInit.isError, true);
  assert.equal(diffInit.structuredContent.compact.includes('https://example.test/items/'), false, 'initial diff must not leak href URLs');

  // Toggling readOnly on Account ID emits [readonly=true] instead of empty []
  await page.evaluate(() => { document.getElementById('aid').readOnly = true; });
  const diffRoTrue = await client.callTool({ name: 'browser_snapshot_diff', arguments: { format: 'compact' } });
  assert.notEqual(diffRoTrue.isError, true);
  assert.match(diffRoTrue.structuredContent.compact, /~ @r[a-f0-9]+_e0_\d+ textbox "Account ID" \[readonly=true\]/);
  assert.equal(diffRoTrue.structuredContent.compact.includes('[]'), false);

  // Toggling readOnly back to false + adding/removing links emits [readonly=false] and zero href URLs
  await page.evaluate(() => {
    document.getElementById('aid').readOnly = false;
    document.getElementById('status').textContent = 'Account ID unlocked.';
    document.getElementById('link1').closest('tr').remove();
    const tr = document.createElement('tr');
    tr.innerHTML = '<td><a id="link3" href="https://example.test/items/3">Item Three</a></td>';
    document.querySelector('tbody').appendChild(tr);
  });
  const diffInc = await client.callTool({ name: 'browser_snapshot_diff', arguments: { format: 'compact' } });
  assert.notEqual(diffInc.isError, true);
  const incText = diffInc.structuredContent.compact;
  assert.match(incText, /~ @r[a-f0-9]+_e0_\d+ textbox "Account ID" \[readonly=false\]/);
  assert.equal(incText.includes('https://example.test/items/'), false, 'incremental diff must not leak added or removed href URLs');
  assert.match(incText, /\+ @r[a-f0-9]+_e0_\d+ link "Item Three"/);
  assert.match(incText, /- link "Item One"/);
  assert.ok(incText.includes('+text: Account ID unlocked.'));
  assert.ok(incText.includes('-text: All fields editable.'));
});

test('take_screenshot annotate overlays Set-of-Marks badges, cleans up DOM, and ifChanged skips duplicate image bytes', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <main style="padding:20px">
      <button id="a" style="padding:10px 20px">First Button</button>
      <button id="b" style="padding:10px 20px">Second Button</button>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  const annotated = await client.callTool({ name: 'browser_take_screenshot', arguments: { annotate: true, type: 'png' } });
  assert.notEqual(annotated.isError, true);
  const img = annotated.content.find(c => c.type === 'image');
  const metaText = annotated.content.find(c => c.type === 'text');
  assert.ok(img && img.data.length > 100);
  assert.ok(metaText);
  const meta = JSON.parse(metaText.text);
  assert.equal(meta.annotations.length, 2);
  assert.equal(meta.annotations[0].index, 1);
  assert.equal(meta.annotations[0].name, 'First Button');
  // Overlay must be removed from DOM after capture
  const overlayLeft = await page.evaluate(() => Boolean(document.getElementById('__jev_som_overlay')));
  assert.equal(overlayLeft, false);

  // ifChanged on unchanged screen omits image bytes (0 Vision tokens)
  const first = await client.callTool({ name: 'browser_take_screenshot', arguments: { ifChanged: true, type: 'png' } });
  assert.ok(first.content.some(c => c.type === 'image'));
  const second = await client.callTool({ name: 'browser_take_screenshot', arguments: { ifChanged: true, type: 'png' } });
  assert.equal(second.content.some(c => c.type === 'image'), false);
  assert.equal(second.structuredContent.unchanged, true);
});

test('browser_read extracts clean main text and strips nav/footer/script noise', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <nav>Top Nav Noise</nav>
    <main>
      <h1>Release Notes</h1>
      <p>Main article body content here.</p>
      <script>const hiddenSecret = 123;</script>
    </main>
    <footer>Footer Copyright Noise</footer>
  `);
  const { client } = await connectMcp(t, core);

  const res = await client.callTool({ name: 'browser_read', arguments: {} });
  assert.notEqual(res.isError, true);
  assert.match(res.structuredContent.text, /# Release Notes/);
  assert.match(res.structuredContent.text, /Main article body content here/);
  assert.ok(!res.structuredContent.text.includes('Top Nav Noise'));
  assert.ok(!res.structuredContent.text.includes('Footer Copyright Noise'));
  assert.ok(!res.structuredContent.text.includes('hiddenSecret'));
});

test('blockResources aborts blocked types and allowedDomains blocks unauthorized hosts', async t => {
  let imageRequested = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/pixel.png') {
      imageRequested = true;
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([137, 80, 78, 71]));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><h1>Fast Page</h1><img src="/pixel.png" /></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => server.close());

  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  // Only Chromium can check redirect hops; the other engines refuse the allowlist unless the caller accepts that.
  if ((process.env.JEV_BROWSER ?? 'chromium') !== 'chromium') {
    const refused = new JevBrowser({ page, allowedDomains: ['127.0.0.1'] });
    await assert.rejects(refused.goto(`http://127.0.0.1:${port}/`), err => err.code === 'CONFIG' && /allowedDomains cannot check HTTP redirect hops/.test(err.message));
    await refused.close();
  }
  const core = new JevBrowser({ page, blockResources: ['image'], allowedDomains: ['127.0.0.1'], ...((process.env.JEV_BROWSER ?? 'chromium') === 'chromium' ? {} : { allowUnverifiedRedirects: true }) });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  await core.goto(`http://127.0.0.1:${port}/`);
  assert.equal(imageRequested, false, 'Blocked image resource must never hit the server');

  await assert.rejects(
    core.goto('https://example.com/'),
    err => err.code === 'ACTION_DENIED',
  );
});

test('browser_webmcp is opt-in via --caps webmcp and bridges navigator.modelContext with untrusted flag', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <script>
      navigator.modelContext = {
        async listTools() { return [{ name: 'add_item', description: 'Add an item' }]; },
        async callTool(name, args) { return { invoked: name, qty: args.qty }; }
      };
    </script>
    <p>WebMCP demo</p>
  `);

  // Disabled without --caps webmcp
  const noCap = await connectMcp(t, core, { capabilities: [] });
  assert.equal(noCap.tools.some(x => x.name === 'browser_webmcp'), false);

  // Enabled with --caps webmcp
  const withCap = await connectMcp(t, core, { capabilities: ['webmcp'] });
  assert.equal(withCap.tools.some(x => x.name === 'browser_webmcp'), true);

  const listRes = await withCap.client.callTool({ name: 'browser_webmcp', arguments: { action: 'list' } });
  assert.notEqual(listRes.isError, true);
  assert.equal(listRes.structuredContent.supported, true);
  assert.equal(listRes.structuredContent.untrusted, true);
  assert.equal(listRes.structuredContent.tools[0].name, 'add_item');

  const callRes = await withCap.client.callTool({ name: 'browser_webmcp', arguments: { action: 'call', name: 'add_item', args: { qty: 3 } } });
  assert.notEqual(callRes.isError, true);
  assert.equal(callRes.structuredContent.untrusted, true);
  assert.deepEqual(callRes.structuredContent.result, { invoked: 'add_item', qty: 3 });
});
