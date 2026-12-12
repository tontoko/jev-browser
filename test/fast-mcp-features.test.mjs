import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { JevBrowser, redactSecrets, redactString } from '../dist/index.js';
import { commandSchemas, parseCommand } from '../dist/commands.js';
import { nativeSchemas, parseNative } from '../dist/native-schemas.js';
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

  // 2. stopOnFirstError: true (default) stops after failing step & enforces capabilities
  const capRes = await client.callTool({
    name: 'browser_batch_execute',
    arguments: {
      steps: [
        { command: 'evaluate', args: { function: '() => 1' } },
        { command: 'snapshot', args: {} },
      ],
    },
  });
  assert.notEqual(capRes.isError, true);
  assert.equal(capRes.structuredContent.status, 'partial');
  assert.equal(capRes.structuredContent.failed, 1);
  assert.equal(capRes.structuredContent.stoppedEarly, true);
  assert.equal(capRes.structuredContent.results.length, 1);
  assert.equal(capRes.structuredContent.results[0].error.code, 'CAPABILITY_DISABLED');

  // 3. stopOnFirstError: false continues past errors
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
  assert.equal(contRes.structuredContent.results[0].ok, false);
  assert.equal(contRes.structuredContent.results[1].ok, true);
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

  // Default browser_tools omits inputSchema to stay compact
  const defaultCatalog = await minimal.client.callTool({ name: 'browser_tools', arguments: {} });
  assert.notEqual(defaultCatalog.isError, true);
  assert.equal(defaultCatalog.structuredContent.tools.every(item => item.inputSchema === undefined), true);

  // On-demand schema lookup via exact command (with or without browser_ prefix) and query + includeSchema
  const fullByName = new Map(full.tools.map(tool => [tool.name, tool.inputSchema]));
  for (const lookup of [{ command: 'select_option' }, { command: 'browser_select_option' }]) {
    const res = await minimal.client.callTool({ name: 'browser_tools', arguments: lookup });
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent.total, 1);
    assert.equal(res.structuredContent.tools[0].command, 'select_option');
    assert.deepEqual(res.structuredContent.tools[0].inputSchema, fullByName.get('browser_select_option'));
  }

  const screenLookup = await minimal.client.callTool({ name: 'browser_tools', arguments: { command: 'screen' } });
  assert.notEqual(screenLookup.isError, true);
  assert.equal(screenLookup.structuredContent.total, 1);
  assert.deepEqual(screenLookup.structuredContent.tools[0].inputSchema, fullByName.get('browser_screen'));
  for (const combinator of ['oneOf', 'anyOf', 'allOf']) {
    assert.equal(screenLookup.structuredContent.tools[0].inputSchema[combinator], undefined);
  }

  const webmcpLookup = await minimal.client.callTool({ name: 'browser_tools', arguments: { query: 'webmcp', includeSchema: true } });
  assert.notEqual(webmcpLookup.isError, true);
  assert.equal(webmcpLookup.structuredContent.total, 1);
  assert.deepEqual(webmcpLookup.structuredContent.tools[0].inputSchema, fullByName.get('browser_webmcp'));

  // Active --caps restrictions prevent disabled commands from being exposed via command lookup or schema projection
  const restricted = await connectMcp(t, core, { toolProfile: 'minimal', capabilities: [] });
  for (const args of [{ command: 'webmcp' }, { command: 'evaluate' }, { query: 'webmcp', includeSchema: true }]) {
    const res = await restricted.client.callTool({ name: 'browser_tools', arguments: args });
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent.total, 0);
    assert.deepEqual(res.structuredContent.tools, []);
  }
});

test('Unified validation diagnostics cover gateway calls, batch_execute steps, and all 60 commands', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent('<button id="b">Tap</button>');
  const { client } = await connectMcp(t, core, { toolProfile: 'minimal' });

  const parseError = res => {
    assert.equal(res.isError, true);
    return JSON.parse(res.content[0].text).error;
  };

  // Malformed gateway arguments return INVALID_ARGUMENT with details.issues, never OPERATION_FAILED
  for (const [name, args] of [
    ['browser_tools', { unknownProp: 1 }],
    ['browser_tools', { category: 'bogus' }],
    ['browser_query', { command: 'snapshot', extraKey: true }],
    ['browser_query', { command: 42 }],
    ['browser_execute', { command: 42 }],
    ['browser_execute', {}],
  ]) {
    const err = parseError(await client.callTool({ name, arguments: args }));
    assert.equal(err.code, 'INVALID_ARGUMENT', `${name} ${JSON.stringify(args)} must return INVALID_ARGUMENT`);
    assert.ok(Array.isArray(err.details?.issues) && err.details.issues.length > 0, `${name} must return details.issues`);
  }

  // Invalid command args via browser_query, browser_execute (including .refine()), and batch_execute
  const badQuery = parseError(await client.callTool({ name: 'browser_query', arguments: { command: 'assert', args: { target: '#b' } } }));
  assert.equal(badQuery.code, 'INVALID_ARGUMENT');
  assert.ok(badQuery.details.issues.some(i => i.path === 'property'));

  const badRefine = parseError(await client.callTool({ name: 'browser_execute', arguments: { command: 'webmcp', args: { action: 'call' } } }));
  assert.equal(badRefine.code, 'INVALID_ARGUMENT');
  assert.ok(badRefine.details.issues.some(i => i.message.includes('webmcp call requires a tool name')));

  const badBatch = await client.callTool({
    name: 'browser_execute',
    arguments: {
      command: 'batch_execute',
      args: {
        steps: [
          { command: 'snapshot', args: {} },
          { command: 'select_option', args: {} },
        ],
      },
    },
  });
  assert.notEqual(badBatch.isError, true);
  assert.equal(badBatch.structuredContent.status, 'partial');
  assert.equal(badBatch.structuredContent.results[1].ok, false);
  assert.equal(badBatch.structuredContent.results[1].error.code, 'INVALID_ARGUMENT');
  assert.ok(badBatch.structuredContent.results[1].error.details.issues.length > 0);

  // Every one of the 60 commands returns INVALID_ARGUMENT with structured details.issues on parseCommand
  const allNames = Object.keys(commandSchemas);
  assert.equal(allNames.length, 60);
  for (const name of allNames) {
    let caught;
    try { parseCommand({ command: name, __invalid_probe_field__: 1 }); } catch (err) { caught = err; }
    assert.ok(caught, `parseCommand(${name}) must throw on invalid args`);
    assert.equal(caught.code, 'INVALID_ARGUMENT', `${name} must throw INVALID_ARGUMENT`);
    assert.ok(Array.isArray(caught.details?.issues) && caught.details.issues.length > 0, `${name} must include details.issues`);
    for (const issue of caught.details.issues) {
      assert.equal(typeof issue.path, 'string');
      assert.ok(issue.path.length > 0);
      assert.equal(typeof issue.message, 'string');
      assert.ok(issue.message.length > 0);
    }
  }

  // Every native command returns INVALID_ARGUMENT with structured details.issues on parseNative
  for (const name of Object.keys(nativeSchemas)) {
    let caught;
    try { parseNative({ command: name, __invalid_probe_field__: 1 }); } catch (err) { caught = err; }
    assert.ok(caught, `parseNative(${name}) must throw on invalid args`);
    assert.equal(caught.code, 'INVALID_ARGUMENT', `parseNative(${name}) must throw INVALID_ARGUMENT`);
    assert.ok(Array.isArray(caught.details?.issues) && caught.details.issues.length > 0, `parseNative(${name}) must include details.issues`);
  }
});
