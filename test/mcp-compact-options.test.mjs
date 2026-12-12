import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { parseCLI } from '../dist/cli-options.js';
import { JevBrowser } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { fixtureBrowser } from './helpers.mjs';

async function connectMcp(t, core, options = {}) {
  const server = createMcpServer(core, options);
  const client = new Client({ name: 'mcp-compact-options', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st);
  await client.connect(ct);
  return { client, tools: (await client.listTools()).tools };
}

test('default createMcpServer preserves full 59-tool catalog, structuredContent, and trims repeated schema prose', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent('<main><h1>Home</h1><button id="ok">OK</button></main>');

  const { client, tools } = await connectMcp(t, core);
  assert.equal(tools.length, 59);
  const catalogBytes = Buffer.byteLength(JSON.stringify(tools));
  // Baseline prior to trimming shared observation and targetFields prose was 76,542 bytes.
  assert.ok(catalogBytes < 72_000, `Expected trimmed full catalog < 72000 bytes, got ${catalogBytes}`);

  const snap = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.notEqual(snap.isError, true);
  assert.ok(snap.structuredContent && typeof snap.structuredContent === 'object');
  assert.deepEqual(JSON.parse(snap.content[0].text), JSON.parse(JSON.stringify(snap.structuredContent)));
});

test('omitStructuredContent omits duplicate structuredContent, cuts payload roughly in half, and preserves redaction', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  const rows = Array.from({ length: 20 }, (_, i) => `<tr><td>Row ${i}</td><td><button id="b${i}">Edit ${i}</button></td></tr>`).join('');
  await page.setContent(`
    <main>
      <h1>Billing</h1>
      <p id="secret">Authorization: Bearer topsecret_token_9876543210</p>
      <p id="key">Key: sk-proj-abcdefghijklmnopqrstuvwxyz123456</p>
      <table><tbody>${rows}</tbody></table>
    </main>
  `);

  const full = await connectMcp(t, core);
  const compact = await connectMcp(t, core, { omitStructuredContent: true, toolProfile: 'compact' });

  const fullSnap = await full.client.callTool({ name: 'browser_snapshot', arguments: {} });
  const compactSnap = await compact.client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.notEqual(compactSnap.isError, true);
  assert.equal(compactSnap.structuredContent, undefined);
  assert.equal(compactSnap.content.length, 1);
  assert.equal(compactSnap.content[0].type, 'text');

  const fullBytes = Buffer.byteLength(JSON.stringify(fullSnap));
  const compactBytes = Buffer.byteLength(JSON.stringify(compactSnap));
  assert.ok(compactBytes < fullBytes * 0.6, `Expected omitStructuredContent (${compactBytes} B) < 60% of default (${fullBytes} B)`);

  // Secret redaction still applies to content[0].text
  assert.ok(!compactSnap.content[0].text.includes('topsecret_token_9876543210'));
  assert.ok(compactSnap.content[0].text.includes('Bearer [REDACTED]'));
  assert.ok(!compactSnap.content[0].text.includes('sk-proj-abcdefghijklmnopqrstuvwxyz123456'));
  assert.ok(compactSnap.content[0].text.includes('[REDACTED_API_KEY]'));

  // browser_tools also omits structuredContent when omitStructuredContent is true
  const listed = await compact.client.callTool({ name: 'browser_tools', arguments: { query: 'diagnose' } });
  assert.notEqual(listed.isError, true);
  assert.equal(listed.structuredContent, undefined);
  const parsedTools = JSON.parse(listed.content[0].text);
  assert.equal(parsedTools.profile, 'compact');
  assert.ok(parsedTools.tools.some(item => item.command === 'diagnose'));

  // take_screenshot with ifChanged: true returning unchanged metadata also omits structuredContent
  await compact.client.callTool({ name: 'browser_execute', arguments: { command: 'take_screenshot', args: { ifChanged: true } } });
  const unchanged = await compact.client.callTool({ name: 'browser_execute', arguments: { command: 'take_screenshot', args: { ifChanged: true } } });
  assert.notEqual(unchanged.isError, true);
  assert.equal(unchanged.structuredContent, undefined);
  assert.equal(JSON.parse(unchanged.content[0].text).unchanged, true);
});

test('compactResults trims intermediate snapshot, snapshot_diff, and find_elements in batch_execute while keeping final step and errors', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <main>
      <h1>Batch Trim</h1>
      <button id="btn" onclick="document.getElementById('out').textContent='Bearer leaked_secret_1234567890'">Trigger</button>
      <div id="out">Initial</div>
    </main>
  `);

  const serverCompact = await connectMcp(t, core, { compactResults: true, omitStructuredContent: true });
  const res = await serverCompact.client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      steps: [
        { command: 'snapshot', args: {} },
        { command: 'find_elements', args: { role: 'button' } },
        { command: 'click', args: { target: '#btn' } },
        { command: 'snapshot_diff', args: {} },
        { command: 'snapshot', args: {} },
      ],
    },
  });
  assert.notEqual(res.isError, true);
  assert.equal(res.structuredContent, undefined);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.status, 'complete');
  assert.equal(body.results.length, 5);

  // Step 0: intermediate snapshot -> trimmed
  const s0 = body.results[0].result;
  assert.equal(s0.omitted, true);
  assert.equal(typeof s0.url, 'string');
  assert.equal(typeof s0.observationId, 'string');
  assert.ok(s0.elementCount >= 1);
  assert.ok(s0.textCount >= 1);
  assert.equal(s0.elements, undefined);
  assert.equal(s0.texts, undefined);

  // Step 1: intermediate find_elements -> trimmed
  const s1 = body.results[1].result;
  assert.equal(s1.omitted, true);
  assert.equal(typeof s1.url, 'string');
  assert.equal(s1.elementCount, 1);
  assert.equal(s1.textCount, 0);
  assert.equal(s1.elements, undefined);

  // Step 2: click -> preserved
  assert.equal(body.results[2].ok, true);
  assert.equal(body.results[2].result.omitted, undefined);

  // Step 3: intermediate snapshot_diff -> trimmed
  const s3 = body.results[3].result;
  assert.equal(s3.omitted, true);
  assert.equal(typeof s3.url, 'string');
  assert.equal(typeof s3.elementCount, 'number');
  assert.equal(typeof s3.textCount, 'number');
  assert.equal(s3.addedElements, undefined);
  assert.equal(s3.addedTexts, undefined);

  // Step 4: final snapshot -> preserved in full and redacted
  const s4 = body.results[4].result;
  assert.equal(s4.omitted, undefined);
  assert.ok(Array.isArray(s4.elements) && s4.elements.length >= 1);
  assert.ok(Array.isArray(s4.texts) && s4.texts.length >= 1);
  assert.ok(!res.content[0].text.includes('leaked_secret_1234567890'));
  assert.ok(res.content[0].text.includes('Bearer [REDACTED]'));

  // Error objects are preserved in full even with compactResults enabled
  const errRes = await serverCompact.client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      stopOnFirstError: false,
      steps: [
        { command: 'snapshot', args: {} },
        { command: 'batch_execute', args: { steps: [] } },
      ],
    },
  });
  const errBody = JSON.parse(errRes.content[0].text);
  assert.equal(errBody.results[0].result.omitted, true);
  assert.equal(errBody.results[1].ok, false);
  assert.equal(errBody.results[1].error.code, 'INVALID_ARGUMENT');
  assert.match(errBody.results[1].error.message, /Nested batch_execute/);

  // Per-call compactResults: false overrides server-level compactResults: true
  const overrideRes = await serverCompact.client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      compactResults: false,
      steps: [
        { command: 'snapshot', args: {} },
        { command: 'assert', args: { target: 'h1', property: 'text', expected: 'Batch Trim' } },
      ],
    },
  });
  const overrideBody = JSON.parse(overrideRes.content[0].text);
  assert.equal(overrideBody.results[0].result.omitted, undefined);
  assert.ok(Array.isArray(overrideBody.results[0].result.elements));

  // Default server (compactResults: false) supports per-call compactResults: true
  const defaultServer = await connectMcp(t, core);
  const perCall = await defaultServer.client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      compactResults: true,
      steps: [
        { command: 'snapshot', args: {} },
        { command: 'assert', args: { target: 'h1', property: 'text', expected: 'Batch Trim' } },
      ],
    },
  });
  assert.equal(perCall.structuredContent.results[0].result.omitted, true);
  assert.equal(perCall.structuredContent.results[1].ok, true);
});

test('CLI parses --omit-structured-content and --compact-results and documents them in --help', () => {
  const parsed = parseCLI(['mcp', '--tool-profile', 'compact', '--omit-structured-content', '--compact-results']);
  assert.equal(parsed.values['tool-profile'], 'compact');
  assert.equal(parsed.values['omit-structured-content'], true);
  assert.equal(parsed.values['compact-results'], true);

  const help = execFileSync(process.execPath, ['dist/cli.js', '--help'], {
    encoding: 'utf8',
    env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
  });
  assert.match(help, /--omit-structured-content/);
  assert.match(help, /--compact-results/);
});
