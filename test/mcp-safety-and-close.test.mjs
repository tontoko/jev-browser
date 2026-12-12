import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { JevBrowser } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { commandSafety, isReadOnlyCommand } from '../dist/command-safety.js';
import { parseCommand } from '../dist/commands.js';
import { fixtureBrowser, httpServer } from './helpers.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

async function connectInMemory(t, browserOrFactory, options = {}) {
  const server = createMcpServer(browserOrFactory, options);
  const client = new Client({ name: 'mcp-safety-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st);
  await client.connect(ct);
  return { client, server, tools: (await client.listTools()).tools };
}

function parseToolError(result) {
  const text = result.content.find(item => item.type === 'text')?.text;
  return text ? JSON.parse(text).error : undefined;
}

test('MCP tools report explicit boolean annotations with accurate readOnly, destructive, and idempotent hints', async t => {
  const { tools: fullTools } = await connectInMemory(
    t,
    async () => { throw new Error('Unexpected browser startup'); },
    { vision: true },
  );
  const { tools: minimalTools } = await connectInMemory(
    t,
    async () => { throw new Error('Unexpected browser startup'); },
    { toolProfile: 'minimal' },
  );

  for (const tool of [...fullTools, ...minimalTools]) {
    assert.ok(tool.annotations, `${tool.name} must define annotations`);
    for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations[key], 'boolean', `${tool.name}.annotations.${key} must be boolean`);
    }
    if (tool.annotations.readOnlyHint) {
      assert.equal(tool.annotations.destructiveHint, false, `${tool.name} read-only tool must not be destructive`);
    }
  }

  const byName = new Map(fullTools.map(tool => [tool.name, tool.annotations]));

  const conditionalCommands = [
    'console_messages', 'network_requests', 'canvas_inspect', 'design_audit', 'perf_audit',
    'take_screenshot', 'tabs', 'downloads', 'cookies', 'storage', 'webmcp', 'screen',
  ];
  for (const cmd of conditionalCommands) {
    assert.equal(byName.get(`browser_${cmd}`).readOnlyHint, false, `browser_${cmd} must have readOnlyHint: false`);
  }

  const pureReadCommands = [
    'screen_decide', 'snapshot', 'snapshot_diff', 'find_elements', 'diagnose', 'gpu_info', 'read',
    'observe', 'extract', 'semantic_locate', 'semantic_locate_batch', 'semantic_compare',
    'semantic_assert', 'semantic_compare_batch', 'semantic_assert_batch', 'screenshot',
    'frames', 'assert', 'wait_for',
  ];
  for (const cmd of pureReadCommands) {
    const ann = byName.get(`browser_${cmd}`);
    assert.equal(ann.readOnlyHint, true, `browser_${cmd} readOnlyHint`);
    assert.equal(ann.destructiveHint, false, `browser_${cmd} destructiveHint`);
    assert.equal(ann.idempotentHint, true, `browser_${cmd} idempotentHint`);
  }

  for (const cmd of ['close', 'resize', 'hover', 'check', 'select_option', 'goto', 'navigate', 'take_screenshot']) {
    const ann = byName.get(`browser_${cmd}`);
    assert.equal(ann.destructiveHint, false, `browser_${cmd} destructiveHint`);
    assert.equal(ann.idempotentHint, true, `browser_${cmd} idempotentHint`);
  }

  for (const cmd of ['click', 'type', 'act', 'run', 'evaluate', 'file_upload', 'storage', 'cookies', 'batch_execute']) {
    assert.equal(byName.get(`browser_${cmd}`).destructiveHint, true, `browser_${cmd} destructiveHint`);
  }

  assert.equal(Object.keys(commandSafety).length, fullTools.length);
});

test('browser_tools exposes readOnlyMode and filters read/write categories accurately', async t => {
  const { client } = await connectInMemory(
    t,
    async () => { throw new Error('Unexpected browser startup'); },
    { toolProfile: 'compact' },
  );

  const readList = await client.callTool({ name: 'browser_tools', arguments: { category: 'read' } });
  assert.notEqual(readList.isError, true);
  const readByCmd = new Map(readList.structuredContent.tools.map(item => [item.command, item]));
  assert.equal(readByCmd.get('diagnose')?.readOnlyMode, 'always');
  assert.equal(readByCmd.get('diagnose')?.readOnly, true);
  assert.equal(readByCmd.get('cookies')?.readOnlyMode, 'conditional');
  assert.equal(readByCmd.get('cookies')?.readOnly, false);
  assert.equal(readByCmd.get('take_screenshot')?.readOnlyMode, 'conditional');
  assert.equal(readByCmd.has('click'), false);

  const writeList = await client.callTool({ name: 'browser_tools', arguments: { category: 'write' } });
  assert.notEqual(writeList.isError, true);
  const writeByCmd = new Map(writeList.structuredContent.tools.map(item => [item.command, item]));
  assert.equal(writeByCmd.get('click')?.readOnlyMode, 'never');
  assert.equal(writeByCmd.get('cookies')?.readOnlyMode, 'conditional');
  assert.equal(writeByCmd.has('diagnose'), false);
});

test('browser_query rejects mutating options before browser startup and accepts read-only sub-actions', async t => {
  let lazyLaunches = 0;
  const idle = await connectInMemory(
    t,
    async () => { lazyLaunches++; throw new Error('Unexpected browser startup'); },
    { toolProfile: 'minimal' },
  );

  const rejectedCalls = [
    ['console_messages', { clear: true }],
    ['network_requests', { clear: true }],
    ['canvas_inspect', { orbitSweep: true }],
    ['canvas_inspect', { checkBottleneck: true }],
    ['design_audit', { viewports: ['mobile'] }],
    ['design_audit', { preset: 'mobile-one-hand' }],
    ['design_audit', { colorSchemes: ['dark'] }],
    ['design_audit', { checkReducedMotion: true }],
    ['perf_audit', { throttle: 'mobile' }],
    ['take_screenshot', { filename: 'out.png' }],
    ['tabs', { action: 'new' }],
    ['downloads', { action: 'cancel', index: 0 }],
    ['cookies', { action: 'clear' }],
    ['storage', { area: 'local', action: 'clear' }],
    ['webmcp', { action: 'call', name: 'tool_a' }],
    ['screen', { action: 'click', observationId: 'obs-1', x: 5, y: 5 }],
  ];

  for (const [command, args] of rejectedCalls) {
    const res = await idle.client.callTool({ name: 'browser_query', arguments: { command, args } });
    assert.equal(res.isError, true, `${command} ${JSON.stringify(args)} must be rejected`);
    const err = parseToolError(res);
    assert.equal(err?.code, 'INVALID_ARGUMENT', `${command} error code`);
    assert.match(err?.message ?? '', /browser_execute/, `${command} must direct caller to browser_execute`);
  }
  assert.equal(lazyLaunches, 0, 'rejected browser_query calls must not launch a browser');

  const site = await httpServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><html><body><canvas width="120" height="80"></canvas><h1>Ready</h1></body></html>');
  });
  t.after(async () => { await site.close(); });
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.goto(site.url);
  await page.evaluate(() => { localStorage.setItem('k', 'v'); });

  const active = await connectInMemory(t, core, { toolProfile: 'minimal' });
  const acceptedCalls = [
    ['take_screenshot', {}],
    ['tabs', { action: 'list' }],
    ['webmcp', { action: 'list' }],
    ['downloads', { action: 'list' }],
    ['cookies', { action: 'list' }],
    ['storage', { area: 'local', action: 'list' }],
    ['storage', { area: 'local', action: 'get', name: 'k' }],
    ['screen', { action: 'look' }],
    ['console_messages', {}],
    ['network_requests', {}],
    ['design_audit', {}],
    ['perf_audit', {}],
  ];

  for (const [command, args] of acceptedCalls) {
    const res = await active.client.callTool({ name: 'browser_query', arguments: { command, args } });
    assert.notEqual(res.isError, true, `${command} ${JSON.stringify(args)} must be accepted: ${JSON.stringify(res.content)}`);
  }

  assert.equal(isReadOnlyCommand(parseCommand({ command: 'console_messages', clear: true })), false);
  assert.equal(isReadOnlyCommand(parseCommand({ command: 'console_messages' })), true);
  assert.equal(isReadOnlyCommand(parseCommand({ command: 'cookies', action: 'list' })), true);
  assert.equal(isReadOnlyCommand(parseCommand({ command: 'cookies', action: 'clear' })), false);
  assert.equal(isReadOnlyCommand(parseCommand({ command: 'take_screenshot' })), true);
  assert.equal(isReadOnlyCommand(parseCommand({ command: 'take_screenshot', filename: 'a.png' })), false);
});

test('idle and duplicate browser_close calls do not invoke the lazy browser factory', async t => {
  let launches = 0;
  let closes = 0;
  const fakeCore = {
    screenOnly: false,
    hasVision: false,
    isClosed: false,
    async close() { closes++; this.isClosed = true; },
  };
  const { client } = await connectInMemory(
    t,
    async () => { launches++; return fakeCore; },
    { toolProfile: 'minimal' },
  );

  const first = await client.callTool({ name: 'browser_close', arguments: {} });
  assert.notEqual(first.isError, true);
  assert.deepEqual(first.structuredContent, { status: 'closed' });

  const second = await client.callTool({ name: 'browser_close', arguments: {} });
  assert.notEqual(second.isError, true);
  assert.deepEqual(second.structuredContent, { status: 'closed' });

  const viaExecute = await client.callTool({ name: 'browser_execute', arguments: { command: 'close' } });
  assert.notEqual(viaExecute.isError, true);
  assert.deepEqual(viaExecute.structuredContent, { status: 'closed' });

  assert.equal(launches, 0, 'idle browser_close must never invoke lazy factory');
  assert.equal(closes, 0);
});

test('stdio MCP browser_close before launch skips browser startup and preserves post-start lifecycle', async t => {
  let visits = 0;
  const site = await httpServer((req, res) => {
    if (req.url === '/idle-check') visits++;
    res.setHeader('content-type', 'text/html');
    res.end('<p>Idle close check</p>');
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', '--url', `${site.url}/idle-check`],
    env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-idle-close', version: '1' });
  t.after(async () => { await client.close(); await site.close(); });
  await client.connect(transport);

  // Closing while idle must not launch the browser or navigate to --url.
  const idleClose = await client.callTool({ name: 'browser_close', arguments: {} });
  assert.notEqual(idleClose.isError, true);
  assert.deepEqual(idleClose.structuredContent, { status: 'closed' });
  assert.equal(visits, 0, 'idle stdio browser_close must not launch browser');

  // Subsequent non-close tool lazily launches the browser.
  const snap1 = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.notEqual(snap1.isError, true);
  assert.equal(visits, 1);

  // Closing an active session closes it; a second close does not relaunch.
  const activeClose = await client.callTool({ name: 'browser_close', arguments: {} });
  assert.deepEqual(activeClose.structuredContent, { status: 'closed' });
  const duplicateClose = await client.callTool({ name: 'browser_close', arguments: {} });
  assert.deepEqual(duplicateClose.structuredContent, { status: 'closed' });
  assert.equal(visits, 1);

  // Next non-close tool lazily relaunches in ordinary mode.
  const snap2 = await client.callTool({ name: 'browser_snapshot', arguments: {} });
  assert.notEqual(snap2.isError, true);
  assert.equal(visits, 2);
});
