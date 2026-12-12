import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { JevBrowser } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

async function connectMcp(t, core, options = {}) {
  const server = createMcpServer(core, options);
  const client = new Client({ name: 'mcp-format-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(st);
  await client.connect(ct);
  return { client, tools: (await client.listTools()).tools };
}

test('compact snapshot/diff/find_elements and browser_read emit raw unescaped redacted multiline text', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
    await browser.close();
  });

  const secret = 'sk-proj-secret1234567890abcdef';
  const bearer = 'Bearer supersecretvalue987654321';
  await page.setContent(`
    <main>
      <h1>Article "Alpha"</h1>
      <button id="btn" type="button" onclick="document.getElementById('out').textContent='Updated with ${bearer}'">Save Draft ${secret}</button>
      <p>Line one with "quotes" and token ${secret}.</p>
      <div id="out"></div>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  // 1. browser_snapshot (compact)
  const snap = await client.callTool({ name: 'browser_snapshot', arguments: { format: 'compact' } });
  assert.notEqual(snap.isError, true);
  const snapText = snap.content[0].text;
  assert.equal(snapText.includes('\n'), true, 'compact snapshot must have literal newlines');
  assert.equal(snapText.includes('\\n'), false, 'compact snapshot must not JSON-escape newlines');
  assert.equal(snapText.includes('\\"'), false, 'compact snapshot must not JSON-escape quotes');
  assert.equal(snapText.includes(secret), false, 'compact snapshot must redact secrets');
  assert.equal(snapText.includes('[REDACTED_API_KEY]'), true);
  assert.equal(snap.structuredContent.compact, snapText);

  // 2. browser_find_elements (compact)
  const found = await client.callTool({ name: 'browser_find_elements', arguments: { role: 'button', format: 'compact' } });
  assert.notEqual(found.isError, true);
  const findText = found.content[0].text;
  assert.equal(findText.startsWith('@'), true);
  assert.equal(findText.includes('\\"'), false);
  assert.equal(findText.includes(secret), false);
  assert.equal(findText.includes('[REDACTED_API_KEY]'), true);
  assert.equal(found.structuredContent.compact, findText);

  // 3. browser_snapshot_diff (compact)
  await client.callTool({ name: 'browser_click', arguments: { target: '#btn' } });
  const diff = await client.callTool({ name: 'browser_snapshot_diff', arguments: { format: 'compact' } });
  assert.notEqual(diff.isError, true);
  const diffText = diff.content[0].text;
  assert.equal(diffText.includes('\\n'), false);
  assert.equal(diffText.includes('supersecretvalue987654321'), false);
  assert.equal(diffText.includes('Bearer [REDACTED]'), true);
  assert.equal(diff.structuredContent.compact, diffText);

  // 4. browser_read
  const read = await client.callTool({ name: 'browser_read', arguments: {} });
  assert.notEqual(read.isError, true);
  const readText = read.content[0].text;
  assert.equal(readText.includes('# Article "Alpha"'), true);
  assert.equal(readText.includes('\n'), true);
  assert.equal(readText.includes('\\n'), false);
  assert.equal(readText.includes('\\"'), false);
  assert.equal(readText.includes(secret), false);
  assert.equal(readText.includes('[REDACTED_API_KEY]'), true);
  assert.equal(read.structuredContent.text, readText);
});

test('take_screenshot and screenshot return consistent image-free structuredContent metadata and redact annotations', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
    await browser.close();
  });

  const secret = 'ghp_1234567890abcdefghij1234567890';
  await page.setContent(`
    <main style="padding:20px">
      <button id="secret-btn" style="padding:10px 20px">Token ${secret}</button>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  // Changed capture with annotations + ifChanged
  const first = await client.callTool({
    name: 'browser_take_screenshot',
    arguments: { annotate: true, ifChanged: true, type: 'png' },
  });
  assert.notEqual(first.isError, true);
  const firstImg = first.content.find(c => c.type === 'image');
  assert.ok(firstImg && firstImg.data.length > 100);
  assert.equal(first.structuredContent.mimeType, 'image/png');
  assert.equal(first.structuredContent.unchanged, false);
  assert.equal(typeof first.structuredContent.hash, 'string');
  assert.equal('data' in first.structuredContent, false, 'structuredContent must never include base64 data');
  assert.equal(JSON.stringify(first.structuredContent).includes(secret), false, 'annotations must be redacted');
  assert.equal(JSON.stringify(first.structuredContent).includes('[REDACTED_TOKEN]'), true);
  const metaText = first.content.find(c => c.type === 'text');
  assert.ok(metaText && !metaText.text.includes(secret));

  // Unchanged capture matches the same structuredContent metadata shape
  const second = await client.callTool({
    name: 'browser_take_screenshot',
    arguments: { annotate: true, ifChanged: true, type: 'png' },
  });
  assert.notEqual(second.isError, true);
  assert.equal(second.content.some(c => c.type === 'image'), false);
  assert.equal(second.structuredContent.mimeType, 'image/png');
  assert.equal(second.structuredContent.unchanged, true);
  assert.equal(second.structuredContent.hash, first.structuredContent.hash);
  assert.equal(JSON.stringify(second.structuredContent).includes(secret), false);

  // Plain browser_screenshot also returns image-free structuredContent
  const plain = await client.callTool({ name: 'browser_screenshot', arguments: {} });
  assert.notEqual(plain.isError, true);
  assert.equal(plain.content.filter(c => c.type === 'image').length, 1);
  assert.deepEqual(plain.structuredContent, { mimeType: 'image/png', unchanged: false });
});

test('batch_execute extracts native image blocks in step order, strips base64, redacts secrets, and preserves partial isError', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
    await browser.close();
  });

  const secret = 'sk-proj-batchsecret1234567890abcd';
  await page.setContent(`
    <main style="padding:20px">
      <button id="go" style="padding:10px 20px">Action ${secret}</button>
    </main>
  `);
  const { client } = await connectMcp(t, core, { capabilities: [] });

  const batch = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      stopOnFirstError: false,
      steps: [
        { command: 'screenshot', args: {} },
        { command: 'take_screenshot', args: { annotate: true, ifChanged: true, type: 'png' } },
        { command: 'take_screenshot', args: { annotate: true, ifChanged: true, type: 'png' } },
        { command: 'screen', args: { action: 'look' } },
        { command: 'evaluate', args: { function: '() => 1' } },
      ],
    },
  });

  // Partial batch preserves isError !== true so results[] stays readable
  assert.notEqual(batch.isError, true);
  assert.equal(batch.structuredContent.status, 'partial');
  assert.equal(batch.structuredContent.succeeded, 4);
  assert.equal(batch.structuredContent.failed, 1);

  const textBlock = batch.content[0];
  assert.equal(textBlock.type, 'text');
  const images = batch.content.filter(c => c.type === 'image');
  assert.equal(images.length, 3, 'Expected 3 native image blocks (screenshot, changed take_screenshot, screen)');

  // Zero base64 bytes in text or structuredContent
  const structuredJson = JSON.stringify(batch.structuredContent);
  for (const img of images) {
    assert.ok(img.data.length > 100);
    assert.equal(textBlock.text.includes(img.data), false, 'batch text must contain zero raw base64');
    assert.equal(structuredJson.includes(img.data), false, 'batch structuredContent must contain zero raw base64');
  }
  assert.equal(textBlock.text.includes(secret), false, 'batch text must redact secrets');
  assert.equal(structuredJson.includes(secret), false, 'batch structuredContent must redact secrets');

  const [s0, s1, s2, s3, s4] = batch.structuredContent.results;
  assert.equal(s0.result.imageIndex, 0);
  assert.equal('data' in s0.result, false);
  assert.equal(s1.result.imageIndex, 1);
  assert.equal(s1.result.unchanged, false);
  assert.equal('data' in s1.result, false);
  assert.equal(typeof s1.result.hash, 'string');
  assert.equal(s2.result.unchanged, true);
  assert.equal('imageIndex' in s2.result, false);
  assert.deepEqual(s3.result.imageIndices, [2]);
  assert.equal('data' in s3.result.frames[0], false);
  assert.equal(s4.ok, false);
  assert.equal(s4.error.code, 'CAPABILITY_DISABLED');
});

test('structuredContent: false omits structuredContent from every tool response including browser_tools', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await context.close();
    await browser.close();
  });
  await page.setContent('<main><h1>No SC</h1><button id="b">Click me</button></main>');

  const { client } = await connectMcp(t, core, { toolProfile: 'minimal', structuredContent: false });

  const calls = [
    client.callTool({ name: 'browser_tools', arguments: { query: 'read' } }),
    client.callTool({ name: 'browser_query', arguments: { command: 'snapshot', args: { format: 'compact' } } }),
    client.callTool({ name: 'browser_query', arguments: { command: 'read', args: {} } }),
    client.callTool({ name: 'browser_execute', arguments: { command: 'take_screenshot', args: { type: 'png' } } }),
    client.callTool({ name: 'browser_execute', arguments: { command: 'batch_execute', args: { steps: [{ command: 'screenshot', args: {} }] } } }),
  ];
  const responses = await Promise.all(calls);
  for (const res of responses) {
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent, undefined);
    assert.equal('structuredContent' in res, false);
    assert.ok(res.content.length >= 1);
  }
});

test('CLI jev-browser mcp --no-structured-content omits structuredContent over stdio', async t => {
  const site = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<main><h1>Stdio Flag</h1><p>Hello stdio world</p></main>');
  });
  t.after(() => site.close());

  const env = { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', '--url', site.url, '--no-structured-content'],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'mcp-no-sc-stdio', version: '1' });
  await client.connect(transport);
  t.after(async () => {
    const closed = transport._process ? once(transport._process, 'close') : undefined;
    await client.close();
    await closed;
  });

  const read = await client.callTool({ name: 'browser_read', arguments: {} });
  assert.notEqual(read.isError, true);
  assert.equal('structuredContent' in read, false);
  assert.equal(read.content[0].text.includes('# Stdio Flag'), true);
  assert.equal(read.content[0].text.includes('Hello stdio world'), true);

  const shot = await client.callTool({ name: 'browser_take_screenshot', arguments: { type: 'png' } });
  assert.notEqual(shot.isError, true);
  assert.equal('structuredContent' in shot, false);
  assert.equal(shot.content.some(c => c.type === 'image'), true);
});
