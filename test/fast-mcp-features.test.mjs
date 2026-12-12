import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { JevBrowser, redactSecrets, redactString } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { fixtureBrowser } from './helpers.mjs';

async function connectMcp(t, core, options = {}) {
  const server = createMcpServer(core, options);
  const client = new Client({ name: 'fast-mcp-features', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st);
  await client.connect(ct);
  return { client, tools: (await client.listTools()).tools };
}

test('redactSecrets masks Bearer, JWT, API keys, GitHub/AWS/Slack tokens without touching normal values', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const input = {
    auth: 'Authorization: Bearer secret_token_1234567890',
    jwt: `token=${jwt}`,
    openai: 'key sk-proj-abcdefghijklmnop123456',
    github: 'ghp_1234567890abcdefghij1234567890',
    aws: 'AKIAIOSFODNN7EXAMPLE',
    slack: 'xoxb-123456789012-abcdefghij',
    normal: 'Hello world, order #12345',
    nested: [{ ok: true, msg: 'Bearer abcd1234567890' }],
  };
  const out = redactSecrets(input);
  assert.equal(out.auth, 'Authorization: Bearer [REDACTED]');
  assert.equal(out.jwt, 'token=[REDACTED_JWT]');
  assert.equal(out.openai, 'key [REDACTED_API_KEY]');
  assert.equal(out.github, '[REDACTED_TOKEN]');
  assert.equal(out.aws, '[REDACTED_AWS_KEY]');
  assert.equal(out.slack, '[REDACTED_TOKEN]');
  assert.equal(out.normal, 'Hello world, order #12345');
  assert.equal(out.nested[0].msg, 'Bearer [REDACTED]');
  assert.equal(redactString('plain text'), 'plain text');
});

test('batch_execute runs sequential steps, supports stopOnFirstError & continueOnError, and enforces caps', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <main>
      <h1>Batch Form</h1>
      <input id="name" aria-label="Name" />
      <button id="go" onclick="document.getElementById('out').textContent = 'Hi ' + document.getElementById('name').value">Submit</button>
      <div id="out"></div>
    </main>
  `);
  const { client } = await connectMcp(t, core, { capabilities: [] });

  // 1. Happy path multi-step batch
  const okRes = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      steps: [
        { command: 'type', args: { target: '#name', text: 'Alice' } },
        { command: 'click', args: { target: '#go' } },
        { command: 'assert', args: { target: '#out', property: 'text', expected: 'Hi Alice' } },
      ],
    },
  });
  assert.notEqual(okRes.isError, true);
  assert.equal(okRes.structuredContent.status, 'complete');
  assert.equal(okRes.structuredContent.succeeded, 3);
  assert.equal(okRes.structuredContent.failed, 0);
  assert.equal(okRes.structuredContent.stoppedEarly, false);
  assert.equal(okRes.structuredContent.aborted, false);
  assert.equal(okRes.structuredContent.abortReason, undefined);

  // 2. stopOnFirstError: true (default) stops after failing step, enforces caps, and signals MCP isError on total failure
  const capRes = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      steps: [
        { command: 'evaluate', args: { function: '() => 1' } },
        { command: 'snapshot', args: {} },
      ],
    },
  });
  assert.equal(capRes.isError, true);
  assert.equal(capRes.structuredContent.status, 'failed');
  assert.equal(capRes.structuredContent.succeeded, 0);
  assert.equal(capRes.structuredContent.failed, 1);
  assert.equal(capRes.structuredContent.stoppedEarly, true);
  assert.equal(capRes.structuredContent.aborted, false);
  assert.equal(capRes.structuredContent.results.length, 1);
  assert.equal(capRes.structuredContent.results[0].error.code, 'CAPABILITY_DISABLED');

  // 3. stopOnFirstError: false continues past errors (partial success keeps isError unset)
  const contRes = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      stopOnFirstError: false,
      steps: [
        { command: 'batch_execute', args: { steps: [] } },
        { command: 'snapshot', args: {} },
      ],
    },
  });
  assert.notEqual(contRes.isError, true);
  assert.equal(contRes.structuredContent.status, 'partial');
  assert.equal(contRes.structuredContent.failed, 1);
  assert.equal(contRes.structuredContent.succeeded, 1);
  assert.equal(contRes.structuredContent.stoppedEarly, false);
  assert.equal(contRes.structuredContent.aborted, false);
  assert.equal(contRes.structuredContent.results[0].ok, false);
  assert.equal(contRes.structuredContent.results[1].ok, true);

  // 4. Multi-step total failure under stopOnFirstError: false sets status=failed and MCP isError=true
  const allFailRes = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      stopOnFirstError: false,
      steps: [
        { command: 'evaluate', args: { function: '() => 1' } },
        { command: 'batch_execute', args: { steps: [] } },
      ],
    },
  });
  assert.equal(allFailRes.isError, true);
  assert.equal(allFailRes.structuredContent.status, 'failed');
  assert.equal(allFailRes.structuredContent.succeeded, 0);
  assert.equal(allFailRes.structuredContent.failed, 2);
  assert.equal(allFailRes.structuredContent.stoppedEarly, false);
  assert.equal(allFailRes.structuredContent.aborted, false);
  assert.equal(allFailRes.structuredContent.results.length, 2);
  assert.equal(allFailRes.structuredContent.results[0].error.code, 'CAPABILITY_DISABLED');
  assert.equal(allFailRes.structuredContent.results[1].error.code, 'INVALID_ARGUMENT');
  assert.deepEqual(JSON.parse(allFailRes.content[0].text), allFailRes.structuredContent);
});

test('batch_execute preserves completed mutations on timeoutMs under stopOnFirstError false/true and fails on step-0 timeout', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  const resetPage = () => page.setContent(`
    <main>
      <input id="name" aria-label="Name" />
      <button id="go" onclick="document.getElementById('out').textContent = 'Hi ' + document.getElementById('name').value">Submit</button>
      <div id="out"></div>
    </main>
  `);
  await resetPage();
  const { client } = await connectMcp(t, core, { capabilities: [] });

  // 1. timeoutMs after mutation with stopOnFirstError: false preserves step 0 and stops before step 2
  const contTimeout = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      stopOnFirstError: false,
      timeoutMs: 500,
      steps: [
        { command: 'type', args: { target: '#name', text: 'Alice' } },
        { command: 'wait_for', args: { time: 5 } },
        { command: 'click', args: { target: '#go' } },
      ],
    },
  });
  assert.notEqual(contTimeout.isError, true);
  assert.equal(contTimeout.structuredContent.status, 'partial');
  assert.equal(contTimeout.structuredContent.aborted, true);
  assert.equal(contTimeout.structuredContent.stoppedEarly, true);
  assert.equal(contTimeout.structuredContent.abortReason.code, 'TIMEOUT');
  assert.equal(contTimeout.structuredContent.succeeded, 1);
  assert.equal(contTimeout.structuredContent.failed, 1);
  assert.equal(contTimeout.structuredContent.results.length, 2);
  assert.equal(contTimeout.structuredContent.results[0].ok, true);
  assert.equal(contTimeout.structuredContent.results[0].command, 'type');
  assert.equal(contTimeout.structuredContent.results[1].ok, false);
  assert.equal(contTimeout.structuredContent.results[1].command, 'wait_for');
  assert.equal(contTimeout.structuredContent.results[1].error.code, 'TIMEOUT');
  assert.equal(await page.locator('#name').inputValue(), 'Alice');
  assert.equal(await page.locator('#out').textContent(), '');

  // 2. timeoutMs after mutation with stopOnFirstError: true preserves step 0 and stops before step 2
  await resetPage();
  const stopTimeout = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      stopOnFirstError: true,
      timeoutMs: 500,
      steps: [
        { command: 'type', args: { target: '#name', text: 'Bob' } },
        { command: 'wait_for', args: { time: 5 } },
        { command: 'click', args: { target: '#go' } },
      ],
    },
  });
  assert.notEqual(stopTimeout.isError, true);
  assert.equal(stopTimeout.structuredContent.status, 'partial');
  assert.equal(stopTimeout.structuredContent.aborted, true);
  assert.equal(stopTimeout.structuredContent.stoppedEarly, true);
  assert.equal(stopTimeout.structuredContent.abortReason.code, 'TIMEOUT');
  assert.equal(stopTimeout.structuredContent.succeeded, 1);
  assert.equal(stopTimeout.structuredContent.failed, 1);
  assert.equal(stopTimeout.structuredContent.results.length, 2);
  assert.equal(stopTimeout.structuredContent.results[0].ok, true);
  assert.equal(stopTimeout.structuredContent.results[1].ok, false);
  assert.equal(await page.locator('#name').inputValue(), 'Bob');
  assert.equal(await page.locator('#out').textContent(), '');

  // 3. timeoutMs on step 0 reports status=failed and MCP isError=true with preserved abort metadata
  await resetPage();
  const step0Timeout = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      stopOnFirstError: true,
      timeoutMs: 150,
      steps: [
        { command: 'wait_for', args: { time: 5 } },
        { command: 'click', args: { target: '#go' } },
      ],
    },
  });
  assert.equal(step0Timeout.isError, true);
  assert.equal(step0Timeout.structuredContent.status, 'failed');
  assert.equal(step0Timeout.structuredContent.aborted, true);
  assert.equal(step0Timeout.structuredContent.stoppedEarly, true);
  assert.equal(step0Timeout.structuredContent.abortReason.code, 'TIMEOUT');
  assert.equal(step0Timeout.structuredContent.succeeded, 0);
  assert.equal(step0Timeout.structuredContent.failed, 1);
  assert.equal(step0Timeout.structuredContent.results.length, 1);
  assert.equal(step0Timeout.structuredContent.results[0].ok, false);
  assert.equal(step0Timeout.structuredContent.results[0].error.code, 'TIMEOUT');
});

test('find_elements, diagnose, snapshot_diff, and take_screenshot JPEG quality work via MCP and redact secrets', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <main>
      <h1>Dashboard</h1>
      <h2>Settings</h2>
      <form>
        <input name="user_email" type="email" aria-label="Email Address" />
        <button id="save-btn" type="button" onclick="this.textContent='Saved!'; document.getElementById('msg').textContent='Bearer supersecretvalue12345'">Save Changes</button>
        <button id="disabled-btn" type="button" disabled>Disabled Action</button>
      </form>
      <div id="msg"></div>
      <dialog open aria-label="Welcome Modal">Hello modal</dialog>
      <script>console.error('Boom with sk-proj-1234567890abcdefghijklmnop');</script>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  // find_elements by role + text + disabled
  const found = await client.callTool({
    name: 'browser_find_elements',
    arguments: { role: 'button', text: 'save', disabled: false },
  });
  assert.notEqual(found.isError, true);
  assert.equal(found.structuredContent.total, 1);
  assert.equal(found.structuredContent.elements[0].name, 'Save Changes');
  const saveRef = found.structuredContent.elements[0].id;

  // Baseline snapshot_diff after click using live ref from find_elements
  const clicked = await client.callTool({ name: 'browser_click', arguments: { ref: saveRef } });
  assert.notEqual(clicked.isError, true);

  const diff = await client.callTool({ name: 'browser_snapshot_diff', arguments: {} });
  assert.notEqual(diff.isError, true);
  assert.ok(Array.isArray(diff.structuredContent.addedTexts) && diff.structuredContent.addedTexts.length >= 1);
  // Secret in page text should be redacted in MCP output!
  const diffText = diff.content.find(c => c.type === 'text').text;
  assert.ok(!diffText.includes('supersecretvalue12345'), 'Bearer token must be redacted from MCP output');
  assert.ok(diffText.includes('Bearer [REDACTED]'));

  // diagnose returns structure, modals, headings, and redacted console errors
  const diag = await client.callTool({ name: 'browser_diagnose', arguments: {} });
  assert.notEqual(diag.isError, true);
  assert.equal(diag.structuredContent.counts.forms, 1);
  assert.equal(diag.structuredContent.counts.dialogs, 1);
  assert.deepEqual(diag.structuredContent.headings, ['Dashboard', 'Settings']);
  assert.ok(diag.structuredContent.modals.includes('Welcome Modal'));
  assert.ok(diag.structuredContent.consoleErrors.length >= 1);
  const diagText = diag.content.find(c => c.type === 'text').text;
  assert.ok(!diagText.includes('sk-proj-1234567890abcdefghijklmnop'), 'API key in console error must be redacted');
  assert.ok(diagText.includes('[REDACTED_API_KEY]'));

  // take_screenshot JPEG quality: low quality produces smaller payload than high quality
  const lowQ = await client.callTool({ name: 'browser_take_screenshot', arguments: { type: 'jpeg', quality: 10 } });
  const highQ = await client.callTool({ name: 'browser_take_screenshot', arguments: { type: 'jpeg', quality: 95 } });
  assert.notEqual(lowQ.isError, true);
  assert.notEqual(highQ.isError, true);
  const lowImg = lowQ.content.find(c => c.type === 'image');
  const highImg = highQ.content.find(c => c.type === 'image');
  assert.equal(lowImg.mimeType, 'image/jpeg');
  assert.ok(lowImg.data.length < highImg.data.length, 'JPEG quality=10 should be smaller than quality=95');
});

test('Adaptive MCP Tool Catalog profiles (full, compact, minimal) slash tool count and dispatch via gateway', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent('<button id="b" onclick="this.textContent=\'Clicked\'">Tap</button>');

  const full = await connectMcp(t, core, { toolProfile: 'full' });
  const compact = await connectMcp(t, core, { toolProfile: 'compact' });
  const minimal = await connectMcp(t, core, { toolProfile: 'minimal' });

  assert.ok(full.tools.length >= 40, `Expected full profile >= 40 tools, got ${full.tools.length}`);
  assert.equal(compact.tools.length, 13, `Expected compact profile = 13 tools, got ${compact.tools.length}`);
  assert.equal(minimal.tools.length, 4, `Expected minimal profile = 4 tools, got ${minimal.tools.length}`);
  assert.deepEqual(minimal.tools.map(x => x.name).sort(), ['browser_close', 'browser_execute', 'browser_query', 'browser_tools']);

  // Discover commands via browser_tools
  const listed = await minimal.client.callTool({ name: 'browser_tools', arguments: { query: 'diagnose', category: 'read' } });
  assert.notEqual(listed.isError, true);
  assert.equal(listed.structuredContent.tools.some(x => x.command === 'diagnose'), true);

  // browser_query rejects mutating commands
  const denied = await minimal.client.callTool({ name: 'browser_query', arguments: { command: 'click', args: { target: '#b' } } });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /browser_execute/);

  // browser_execute runs mutating command, browser_query reads back
  const exec = await minimal.client.callTool({ name: 'browser_execute', arguments: { command: 'click', args: { target: '#b' } } });
  assert.notEqual(exec.isError, true);
  const queried = await minimal.client.callTool({ name: 'browser_query', arguments: { command: 'assert', args: { target: '#b', property: 'text', expected: 'Clicked' } } });
  assert.notEqual(queried.isError, true);
});
