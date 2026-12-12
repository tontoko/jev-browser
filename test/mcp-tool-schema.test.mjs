import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { executeCommand, parseCommand } from '../dist/commands.js';
import { JevBrowser } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { fixtureBrowser } from './helpers.mjs';

async function connect(t, core, options = { toolProfile: 'full', vision: true }) {
  const state = { starts: 0 };
  const server = createMcpServer(core ?? (async () => { state.starts++; throw new Error('Unexpected browser startup'); }), options);
  const client = new Client({ name: 'mcp-tool-schema', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st); await client.connect(ct);
  return { client, state, tools: (await client.listTools()).tools };
}
function* nodes(schema) {
  if (!schema || typeof schema !== 'object') return;
  yield schema;
  for (const value of Object.values(schema)) yield* Array.isArray(value) ? value.flatMap(item => [...nodes(item)]) : nodes(value);
}
function findUndescribedProperties(rootPath, schema) {
  const undescribed = [];
  const walk = (node, currentPath) => {
    if (!node || typeof node !== 'object') return;
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [key, propSchema] of Object.entries(node.properties)) {
        const propPath = `${currentPath}.${key}`;
        if (!propSchema || typeof propSchema !== 'object' || typeof propSchema.description !== 'string' || !propSchema.description.trim()) {
          undescribed.push(propPath);
        }
        walk(propSchema, propPath);
      }
    }
    if (node.items && typeof node.items === 'object') {
      if (Array.isArray(node.items)) {
        for (const [index, itemSchema] of node.items.entries()) walk(itemSchema, `${currentPath}[${index}]`);
      } else {
        walk(node.items, `${currentPath}[]`);
      }
    }
    if (node.additionalProperties && typeof node.additionalProperties === 'object' && !Array.isArray(node.additionalProperties)) {
      walk(node.additionalProperties, `${currentPath}.*`);
    }
    for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
      if (Array.isArray(node[combinator])) {
        for (const [index, branch] of node[combinator].entries()) walk(branch, `${currentPath}.${combinator}[${index}]`);
      }
    }
  };
  walk(schema, rootPath);
  return undescribed;
}

test('MCP tool fields are recursively described across all 60 tools without top-level combinators', async t => {
  const { tools } = await connect(t);
  assert.equal(tools.length, 60);
  const schema = name => tools.find(tool => tool.name === name).inputSchema;
  const undescribed = [];
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    for (const key of ['oneOf', 'anyOf', 'allOf']) assert.equal(tool.inputSchema[key], undefined, `${tool.name} must not use top-level ${key}`);
    undescribed.push(...findUndescribedProperties(tool.name, tool.inputSchema));
  }
  assert.deepEqual(undescribed, []);
  for (const name of ['instruction', 'planId']) assert.match(schema('browser_act').properties[name].description, /exactly one of instruction or planId/);
  for (const name of ['fields', 'schema']) assert.match(schema('browser_extract').properties[name].description, /exactly one of fields or schema/);
  assert.equal(schema('browser_act').required, undefined);
  assert.deepEqual(schema('browser_extract').required, ['instruction']);
  const item = schema('browser_fill_form').properties.fields.items.properties;
  for (const name of ['target', 'ref', 'type', 'value']) assert.ok(item[name].description, `fill_form field ${name}`);
});

test('browser_evaluate schema omits target fields and rejects them before browser startup', async t => {
  const { client, state, tools } = await connect(t);
  const evalSchema = tools.find(tool => tool.name === 'browser_evaluate').inputSchema;
  assert.deepEqual(Object.keys(evalSchema.properties).sort(), ['arg', 'function']);
  assert.equal(evalSchema.additionalProperties, false);
  for (const extra of [{ target: '#a' }, { ref: 'e1' }, { element: 'Button' }, { frame: 0 }]) {
    assert.throws(() => parseCommand({ command: 'evaluate', function: '() => 1', ...extra }), { code: 'INVALID_ARGUMENT' });
    const res = await client.callTool({ name: 'browser_evaluate', arguments: { function: '() => 1', ...extra } });
    assert.equal(res.isError, true);
  }
  assert.equal(state.starts, 0);
});

test('goto, navigate, and tabs validate URLs consistently and assert rejects mismatched expected types before polling', async t => {
  const { client, state, tools } = await connect(t);
  const assertSchema = tools.find(tool => tool.name === 'browser_assert').inputSchema;
  assert.match(assertSchema.properties.expected.description, /boolean for visible\/hidden\/enabled\/checked/);
  assert.match(assertSchema.properties.expected.description, /non-negative integer for count/);

  for (const bad of [
    { command: 'goto', url: '' },
    { command: 'goto', url: 'not-a-url' },
    { command: 'navigate', url: '' },
    { command: 'navigate', url: 'not-a-url' },
    { command: 'tabs', action: 'new', url: '' },
    { command: 'tabs', action: 'new', url: 'not-a-url' },
    { command: 'assert', target: '#x', property: 'count', expected: '3' },
    { command: 'assert', target: '#x', property: 'count', expected: -1 },
    { command: 'assert', target: '#x', property: 'count', expected: 1.5 },
    { command: 'assert', target: '#x', property: 'visible', expected: 'true' },
    { command: 'assert', target: '#x', property: 'hidden', expected: 1 },
    { command: 'assert', target: '#x', property: 'enabled', expected: 'yes' },
    { command: 'assert', target: '#x', property: 'checked', expected: 'true' },
    { command: 'assert', target: '#x', property: 'text', expected: 123 },
    { command: 'assert', target: '#x', property: 'value', expected: false },
    { command: 'assert', property: 'url', expected: 42 },
    { command: 'assert', property: 'title', expected: true },
  ]) {
    assert.throws(() => parseCommand(bad), { code: 'INVALID_ARGUMENT' }, JSON.stringify(bad));
  }

  for (const valid of [
    { command: 'tabs', action: 'new' },
    { command: 'tabs', action: 'new', url: 'https://example.com/' },
    { command: 'navigate', url: 'https://example.com/' },
    { command: 'assert', target: '#x', property: 'count', expected: 0 },
    { command: 'assert', target: '#x', property: 'visible' },
    { command: 'assert', target: '#x', property: 'checked', expected: true },
    { command: 'assert', property: 'title', expected: 'Home' },
  ]) {
    assert.ok(parseCommand(valid), JSON.stringify(valid));
  }

  const badTabs = await client.callTool({ name: 'browser_tabs', arguments: { action: 'new', url: '' } });
  assert.equal(badTabs.isError, true);
  const badAssert = await client.callTool({ name: 'browser_assert', arguments: { target: '#x', property: 'count', expected: '3' } });
  assert.equal(badAssert.isError, true);
  assert.equal(state.starts, 0);

  // Runtime validateNavigationURL still enforces HTTP(S) schemes with INVALID_URL.
  const browser = await fixtureBrowser(); const context = await browser.newContext(); const page = await context.newPage(); const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await assert.rejects(core.native({ command: 'navigate', url: 'file:///etc/passwd' }), { code: 'INVALID_URL' });
  await assert.rejects(core.native({ command: 'tabs', action: 'new', url: 'file:///etc/passwd' }), { code: 'INVALID_URL' });
});

test('executeCommand forwards timeoutMs for all 7 single commands and enforces batch_execute timeoutMs budgets', async t => {
  const seen = {};
  const stub = {
    screenOnly: false,
    readPage: async opts => { seen.read = opts.timeoutMs; return {}; },
    gpuInfo: async opts => { seen.gpu_info = opts.timeoutMs; return {}; },
    canvasInspect: async opts => { seen.canvas_inspect = opts.timeoutMs; return {}; },
    designAudit: async opts => { seen.design_audit = opts.timeoutMs; return {}; },
    previewCss: async (_req, opts) => { seen.preview_css = opts.timeoutMs; return {}; },
    perfAudit: async opts => { seen.perf_audit = opts.timeoutMs; return {}; },
    webmcp: async (_req, opts) => { seen.webmcp = opts.timeoutMs; return {}; },
  };
  await executeCommand(stub, parseCommand({ command: 'read', timeoutMs: 111 }));
  await executeCommand(stub, parseCommand({ command: 'gpu_info', timeoutMs: 222 }));
  await executeCommand(stub, parseCommand({ command: 'canvas_inspect', timeoutMs: 333 }));
  await executeCommand(stub, parseCommand({ command: 'design_audit', timeoutMs: 444 }));
  await executeCommand(stub, parseCommand({ command: 'preview_css', action: 'clear', timeoutMs: 555 }));
  await executeCommand(stub, parseCommand({ command: 'perf_audit', timeoutMs: 666 }));
  await executeCommand(stub, parseCommand({ command: 'webmcp', action: 'list', timeoutMs: 777 }));
  assert.deepEqual(seen, { read: 111, gpu_info: 222, canvas_inspect: 333, design_audit: 444, preview_css: 555, perf_audit: 666, webmcp: 777 });

  // batch_execute aborts remaining steps when its timeoutMs expires and honors nested step timeoutMs.
  const browser = await fixtureBrowser(); const context = await browser.newContext(); const page = await context.newPage(); const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent('<div id="marker">initial</div>');
  const started = performance.now();
  await assert.rejects(
    executeCommand(core, parseCommand({
      command: 'batch_execute',
      timeoutMs: 120,
      steps: [
        { command: 'wait_for', args: { time: 5 } },
        { command: 'snapshot', args: {} },
      ],
    })),
    error => error.name === 'TimeoutError' || error.code === 'TIMEOUT',
  );
  assert.ok(performance.now() - started < 2000, 'batch_execute should abort promptly when timeoutMs expires');

  // Step timeoutMs inside batch_execute is forwarded and clamped by remaining batch budget.
  let capturedBatchStepTimeout;
  const clampedStub = {
    screenOnly: false,
    readPage: async opts => { capturedBatchStepTimeout = opts.timeoutMs; return {}; },
  };
  const batchRes = await executeCommand(clampedStub, parseCommand({
    command: 'batch_execute',
    timeoutMs: 150,
    steps: [{ command: 'read', args: { timeoutMs: 5000 } }],
  }));
  assert.equal(batchRes.status, 'complete');
  assert.ok(capturedBatchStepTimeout > 0 && capturedBatchStepTimeout <= 150, `expected clamped step timeout <= 150, got ${capturedBatchStepTimeout}`);
});

test('MCP integer fields stay within the timer range and oversized values fail before browser startup', async t => {
  const { client, state, tools } = await connect(t);
  const oversized = tools.flatMap(tool => [...nodes(tool.inputSchema)].filter(node => node.type === 'integer' && !(node.maximum <= 2_147_483_647)).map(() => tool.name));
  assert.deepEqual(oversized, []);
  const run = z.fromJSONSchema(tools.find(tool => tool.name === 'browser_run').inputSchema);
  assert.ok(run.safeParse({ instruction: 'Save', timeoutMs: 2_147_483_647, maxSteps: 1, settleTimeoutMs: 1 }).success);
  assert.equal(run.safeParse({ instruction: 'Save', timeoutMs: 2_147_483_648 }).success, false);
  assert.equal(parseCommand({ command: 'resume', continuationId: 'c', timeoutMs: 2_147_483_647 }).timeoutMs, 2_147_483_647);
  assert.equal(parseCommand({ command: 'click', target: 'button', frame: 0 }).frame, 0);
  for (const input of [{ command: 'resume', continuationId: 'c', timeoutMs: 2 ** 31 }, { command: 'run', instruction: 'Save', maxSteps: 2 ** 53 - 1 }, { command: 'click', target: 'button', frame: 2 ** 31 }, { command: 'tabs', action: 'select', index: 2 ** 31 }])
    assert.throws(() => parseCommand(input), { code: 'INVALID_ARGUMENT' });
  // Node timers overflow above 2^31-1 ms, which previously cancelled the operation after about 1 ms.
  const result = await client.callTool({ name: 'browser_resume', arguments: { continuationId: 'c', timeoutMs: 2 ** 31 } });
  assert.equal(result.isError, true);
  assert.match(result.content.find(item => item.type === 'text').text, /timeoutMs/);
  assert.equal(state.starts, 0);
});

test('browser_select_option matches value or label by default and exact values with by value', async t => {
  const browser = await fixtureBrowser(); const context = await browser.newContext(); const page = await context.newPage(); const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent('<select id=q><option value="2">1</option><option value="1">2</option><option value="b">Banana</option></select>');
  const { client, tools } = await connect(t, core);
  const { properties } = tools.find(tool => tool.name === 'browser_select_option').inputSchema;
  assert.match(properties.values.description, /value or label/);
  assert.match(properties.by.description, /value matches option values exactly/);
  assert.match(properties.by.description, /label matches labels only/);
  assert.match(properties.by.description, /TIMEOUT/);
  const selected = async args => { const result = await client.callTool({ name: 'browser_select_option', arguments: { target: '#q', ...args } }); assert.notEqual(result.isError, true); return page.$eval('#q', select => select.value); };
  // Without by, a string matches the first option whose value or label is equal.
  assert.equal(await selected({ values: ['1'] }), '2');
  assert.equal(await selected({ values: ['Banana'] }), 'b');
  // by value matches values only; by label matches labels only.
  assert.equal(await selected({ values: ['1'], by: 'value' }), '1');
  assert.equal(await selected({ values: ['2'], by: 'value' }), '2');
  assert.equal(await selected({ values: ['1'], by: 'label' }), '2');
  assert.equal(await selected({ values: ['2'], by: 'label' }), '1');
  // A label is not a value: Playwright waits for a matching option until the operation budget ends.
  await assert.rejects(core.native({ command: 'select_option', target: '#q', values: ['Banana'], by: 'value' }, { timeoutMs: 500 }), error => error.code === 'TIMEOUT');
  assert.equal(await page.$eval('#q', select => select.value), '1', 'the previous selection is kept');
});
