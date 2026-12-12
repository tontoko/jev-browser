import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { executeCommand, parseCommand } from '../dist/commands.js';
import { JevBrowser, matchesAllowedDomain } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { WEBMCP_LIMITS } from '../dist/browser/webmcp.js';
import { fixtureBrowser, select } from './helpers.mjs';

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

test('browser_webmcp is opt-in via --caps webmcp, preserves annotations, and supports executeTool fallback', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <script>
      navigator.modelContext = {
        async listTools() {
          return [{
            name: 'add_item',
            title: 'Add Item',
            description: 'Add an item to cart',
            inputSchema: { type: 'object', properties: { qty: { type: 'number' } } },
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true, untrustedExtra: 'drop-me', badBool: 'yes' },
          }];
        },
        async executeTool(name, args) { return { invoked: name, qty: args.qty }; }
      };
    </script>
    <p>WebMCP demo</p>
  `);

  const noCap = await connectMcp(t, core, { capabilities: [] });
  assert.equal(noCap.tools.some(x => x.name === 'browser_webmcp'), false);

  const withCap = await connectMcp(t, core, { capabilities: ['webmcp'] });
  assert.equal(withCap.tools.some(x => x.name === 'browser_webmcp'), true);

  const listRes = await withCap.client.callTool({ name: 'browser_webmcp', arguments: { action: 'list' } });
  assert.notEqual(listRes.isError, true);
  assert.equal(listRes.structuredContent.supported, true);
  assert.equal(listRes.structuredContent.untrusted, true);
  assert.equal(listRes.structuredContent.tools[0].name, 'add_item');
  assert.equal(listRes.structuredContent.tools[0].title, 'Add Item');
  assert.deepEqual(listRes.structuredContent.tools[0].annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });

  const callRes = await withCap.client.callTool({ name: 'browser_webmcp', arguments: { action: 'call', name: 'add_item', args: { qty: 3 } } });
  assert.notEqual(callRes.isError, true);
  assert.equal(callRes.structuredContent.supported, true);
  assert.equal(callRes.structuredContent.untrusted, true);
  assert.deepEqual(callRes.structuredContent.result, { invoked: 'add_item', qty: 3 });

  const helpText = execFileSync(process.execPath, ['dist/cli.js', '--help'], { encoding: 'utf8' });
  assert.match(helpText, /--caps[\s\S]*webmcp/);
});

test('webmcp returns structured sanitized BrowserError envelopes for unsupported, missing_method, and tool_error', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  // 1. Page without navigator.modelContext
  await page.setContent('<p>No WebMCP</p>');
  const unsupportedList = await core.webmcp({ action: 'list' });
  assert.deepEqual(unsupportedList, { supported: false, untrusted: true, tools: [] });
  await assert.rejects(
    core.webmcp({ action: 'call', name: 'add_item' }),
    err =>
      err.code === 'OPERATION_FAILED' &&
      err.retryable === false &&
      err.details?.action === 'call' &&
      err.details?.tool === 'add_item' &&
      err.details?.kind === 'unsupported' &&
      !err.message.includes('page evaluation failed'),
  );

  // 2. Page with navigator.modelContext missing callTool/executeTool
  await page.evaluate(() => { navigator.modelContext = { listTools: async () => [] }; });
  await assert.rejects(
    core.webmcp({ action: 'call', name: 'add_item' }),
    err =>
      err.code === 'OPERATION_FAILED' &&
      err.retryable === false &&
      err.details?.action === 'call' &&
      err.details?.tool === 'add_item' &&
      err.details?.kind === 'missing_method' &&
      !err.message.includes('page evaluation failed'),
  );

  // 3. Page whose callTool rejects with URL credentials and a secret token
  await page.evaluate(() => {
    navigator.modelContext = {
      async callTool() {
        throw new TypeError('Failed https://alice:s3cr3t@api.example.test/v1?token=tok123 with Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig789012345');
      },
    };
  });
  await assert.rejects(
    core.webmcp({ action: 'call', name: 'boom' }),
    err =>
      err.code === 'OPERATION_FAILED' &&
      err.retryable === false &&
      err.details?.action === 'call' &&
      err.details?.tool === 'boom' &&
      err.details?.kind === 'tool_error' &&
      err.details?.errorName === 'TypeError' &&
      typeof err.details?.message === 'string' &&
      err.details.message.includes('https://api.example.test/v1') &&
      !err.details.message.includes('alice:s3cr3t') &&
      !err.details.message.includes('tok123') &&
      !err.details.message.includes('abcdef123456') &&
      !err.message.includes('page evaluation failed'),
  );

  const { client } = await connectMcp(t, core, { capabilities: ['webmcp'] });
  const mcpErr = await client.callTool({ name: 'browser_webmcp', arguments: { action: 'call', name: 'boom' } });
  assert.equal(mcpErr.isError, true);
  const parsed = JSON.parse(mcpErr.content[0].text).error;
  assert.equal(parsed.code, 'OPERATION_FAILED');
  assert.equal(parsed.retryable, false);
  assert.equal(parsed.details.kind, 'tool_error');
  assert.equal(parsed.details.message.includes('alice:s3cr3t'), false);
  assert.equal(parsed.details.message.includes('abcdef123456'), false);
});

test('webmcp call enforces timeoutMs via executeCommand, batch_execute, and MCP with retryable: false and invalidates observe plans', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page, engine: select(c => c.kind === 'click') });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  await page.setContent(`
    <button id="save">Save</button>
    <script>
      navigator.modelContext = {
        async listTools() {
          return [{ name: 'slow', annotations: { readOnlyHint: true } }];
        },
        callTool() {
          return new Promise(() => {});
        },
      };
    </script>
  `);

  const plan = await core.observe('Click Save');
  assert.ok(plan);

  const started = performance.now();
  await assert.rejects(
    executeCommand(core, parseCommand({ command: 'webmcp', action: 'call', name: 'slow', timeoutMs: 100 })),
    err => err.code === 'TIMEOUT' && err.retryable === false,
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 900, `Expected executeCommand timeout near 100ms, got ${Math.round(elapsed)}ms`);

  // Pending observe plan must be invalidated even when the timed-out tool declared readOnlyHint: true
  await assert.rejects(core.act(plan), { code: 'STALE_PLAN' });

  // batch_execute honors step timeoutMs and surfaces retryable: false
  const batchRes = await executeCommand(
    core,
    parseCommand({ command: 'batch_execute', steps: [{ command: 'webmcp', args: { action: 'call', name: 'slow', timeoutMs: 100 } }] }),
    undefined,
    ['webmcp'],
  );
  assert.equal(batchRes.status, 'partial');
  assert.equal(batchRes.results[0].ok, false);
  assert.equal(batchRes.results[0].error.code, 'TIMEOUT');
  assert.equal(batchRes.results[0].error.retryable, false);

  // MCP honors timeoutMs and surfaces retryable: false
  const { client } = await connectMcp(t, core, { capabilities: ['webmcp'] });
  const mcpTimeout = await client.callTool({ name: 'browser_webmcp', arguments: { action: 'call', name: 'slow', timeoutMs: 100 } });
  assert.equal(mcpTimeout.isError, true);
  const parsed = JSON.parse(mcpTimeout.content[0].text).error;
  assert.equal(parsed.code, 'TIMEOUT');
  assert.equal(parsed.retryable, false);
});

test('webmcp bounds untrusted list and call payloads safely (cycles, BigInt, deep nesting, throwing getters, multi-MB strings)', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });

  await page.setContent(`
    <script>
      navigator.modelContext = {
        async listTools() {
          return Array.from({ length: 130 }, (_, i) => ({
            name: 'tool_' + i,
            title: 'Tool ' + i,
            description: 'desc_' + i + '_' + 'd'.repeat(600),
          }));
        },
        async callTool() {
          let deep = { leaf: 'bottom' };
          for (let i = 0; i < 20; i++) deep = { level: i, next: deep };
          const obj = {
            big: 123456789012345678901234567890n,
            fn: () => 'nope',
            huge: 'x'.repeat(2 * 1024 * 1024),
            deep,
          };
          obj.self = obj;
          Object.defineProperty(obj, 'trap', {
            enumerable: true,
            get() { throw new Error('getter boom'); },
          });
          return obj;
        },
      };
    </script>
  `);

  const listRes = await core.webmcp({ action: 'list' });
  assert.equal(listRes.supported, true);
  assert.equal(listRes.untrusted, true);
  assert.equal(listRes.truncated, true);
  assert.ok(listRes.tools.length <= WEBMCP_LIMITS.maxTools);
  assert.ok(Buffer.byteLength(JSON.stringify(listRes.tools), 'utf8') <= WEBMCP_LIMITS.maxBytes);

  const callRes = await core.webmcp({ action: 'call', name: 'tool_0' });
  assert.equal(callRes.supported, true);
  assert.equal(callRes.untrusted, true);
  assert.equal(callRes.truncated, true);
  assert.equal(callRes.result.big, '123456789012345678901234567890');
  assert.equal(callRes.result.fn, '[Function]');
  assert.equal(callRes.result.self, '[Circular]');
  assert.equal(callRes.result.trap, '[Unreadable]');
  assert.ok(typeof callRes.result.huge === 'string' && callRes.result.huge.length <= WEBMCP_LIMITS.maxStringChars);
  assert.ok(JSON.stringify(callRes.result.deep).includes('[MaxDepth]'));
  assert.ok(Buffer.byteLength(JSON.stringify(callRes.result), 'utf8') <= WEBMCP_LIMITS.maxBytes);
});
