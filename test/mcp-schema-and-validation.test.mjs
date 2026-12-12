import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { parseCLI } from '../dist/cli-options.js';
import { commandSchemas, parseCommand } from '../dist/commands.js';
import { createMcpServer } from '../dist/mcp.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

async function connectLazyMcp(t, options = {}) {
  const server = createMcpServer(async () => {
    throw new Error('Browser should not launch during offline schema introspection');
  }, options);
  const client = new Client({ name: 'mcp-schema-and-validation', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(st);
  await client.connect(ct);
  return { client, tools: (await client.listTools()).tools };
}

test('browser_tools keeps compact/minimal startup counts and supports on-demand schema introspection', async t => {
  const full = await connectLazyMcp(t, { toolProfile: 'full', vision: true });
  const compact = await connectLazyMcp(t, { toolProfile: 'compact', vision: true });
  const minimal = await connectLazyMcp(t, { toolProfile: 'minimal', vision: true });

  assert.equal(compact.tools.length, 13, 'compact startup tool count must stay 13');
  assert.equal(minimal.tools.length, 4, 'minimal startup tool count must stay 4');

  // Default list call stays compact with no inputSchema property
  const defaultList = await compact.client.callTool({ name: 'browser_tools', arguments: {} });
  assert.notEqual(defaultList.isError, true);
  assert.equal(defaultList.structuredContent.total, Object.keys(commandSchemas).length);
  for (const item of defaultList.structuredContent.tools) {
    assert.equal('inputSchema' in item, false, `${item.command} must not include inputSchema by default`);
    assert.equal(typeof item.command, 'string');
    assert.equal(typeof item.readOnly, 'boolean');
    assert.equal(typeof item.description, 'string');
  }

  // Exact command lookup (with and without browser_ prefix) implies includeSchema: true
  for (const [profile, client] of [['compact', compact.client], ['minimal', minimal.client]]) {
    for (const commandArg of ['design_audit', 'browser_design_audit']) {
      const inspected = await client.callTool({ name: 'browser_tools', arguments: { command: commandArg } });
      assert.notEqual(inspected.isError, true, `${profile} ${commandArg}`);
      assert.equal(inspected.structuredContent.total, 1);
      const entry = inspected.structuredContent.tools[0];
      assert.equal(entry.command, 'design_audit');
      assert.equal(entry.inputSchema?.type, 'object');
      for (const prop of ['preset', 'viewports', 'checkReducedMotion', 'colorSchemes', 'maxIssues', 'timeoutMs']) {
        assert.ok(prop in entry.inputSchema.properties, `design_audit schema missing ${prop}`);
      }
    }
  }

  // Explicit includeSchema: false with command omits inputSchema
  const withoutSchema = await minimal.client.callTool({
    name: 'browser_tools',
    arguments: { command: 'design_audit', includeSchema: false },
  });
  assert.notEqual(withoutSchema.isError, true);
  assert.equal(withoutSchema.structuredContent.total, 1);
  assert.equal('inputSchema' in withoutSchema.structuredContent.tools[0], false);

  // includeSchema: true generates valid JSON Schema for all 60 commands and matches full profile
  const allWithSchemas = await minimal.client.callTool({ name: 'browser_tools', arguments: { includeSchema: true } });
  assert.notEqual(allWithSchemas.isError, true);
  const allNames = Object.keys(commandSchemas);
  assert.equal(allWithSchemas.structuredContent.total, allNames.length);
  const fullByName = new Map(full.tools.map(tool => [tool.name, tool.inputSchema]));
  for (const item of allWithSchemas.structuredContent.tools) {
    assert.equal(item.inputSchema?.type, 'object', `${item.command} inputSchema must be object`);
    const fullSchema = fullByName.get(`browser_${item.command}`);
    assert.ok(fullSchema, `full profile missing browser_${item.command}`);
    assert.deepEqual(
      Object.keys(item.inputSchema.properties ?? {}).sort(),
      Object.keys(fullSchema.properties ?? {}).sort(),
      `${item.command} properties must match full profile`,
    );
  }
});

test('browser_tools respects capability and vision filters so disabled commands cannot be introspected', async t => {
  const restricted = await connectLazyMcp(t, { toolProfile: 'minimal', capabilities: [], vision: false });

  for (const disabled of ['evaluate', 'init_script', 'webmcp', 'screen_decide', 'cookies', 'route', 'trace']) {
    const res = await restricted.client.callTool({ name: 'browser_tools', arguments: { command: disabled } });
    assert.notEqual(res.isError, true);
    assert.equal(res.structuredContent.total, 0, `${disabled} must not be introspectable when disabled`);
    assert.deepEqual(res.structuredContent.tools, []);
  }

  const allEnabled = await restricted.client.callTool({ name: 'browser_tools', arguments: { includeSchema: true } });
  assert.notEqual(allEnabled.isError, true);
  const names = new Set(allEnabled.structuredContent.tools.map(item => item.command));
  assert.equal(names.has('evaluate'), false);
  assert.equal(names.has('webmcp'), false);
  assert.equal(names.has('screen_decide'), false);
  assert.equal(names.has('design_audit'), true);
});

test('parseCommand reports redacted, bounded field-level issues for all non-screen commands', () => {
  const cases = [
    { input: { command: 'design_audit', preset: 'desktop-two-hand', maxIssues: 0 }, expectedPaths: ['preset', 'maxIssues'] },
    { input: { command: 'perf_audit', throttle: 'turbo', budgets: { maxLcpMs: -5 } }, expectedPaths: ['throttle', 'budgets.maxLcpMs'] },
    { input: { command: 'fill_form', fields: [{ target: '#a', type: 'unknown', value: 123 }] }, expectedPaths: ['fields.0.type', 'fields.0.value'] },
    { input: { command: 'batch_execute', steps: [] }, expectedPaths: ['steps'] },
    { input: { command: 'preview_css', action: 'apply', css: '   ' }, expectedPaths: ['request'] },
    { input: { command: 'act', instruction: 'click', planId: 'plan-1' }, expectedPaths: ['request'] },
  ];

  for (const { input, expectedPaths } of cases) {
    assert.throws(
      () => parseCommand(input),
      error => {
        assert.equal(error.code, 'INVALID_ARGUMENT');
        assert.equal(error.details?.command, input.command);
        assert.ok(Array.isArray(error.details?.issues) && error.details.issues.length > 0);
        const paths = error.details.issues.map(issue => issue.path);
        for (const expectedPath of expectedPaths) {
          assert.ok(paths.includes(expectedPath), `${input.command}: expected path ${expectedPath} in ${JSON.stringify(paths)}`);
          assert.ok(error.message.includes(expectedPath), `${input.command}: expected ${expectedPath} in message ${error.message}`);
        }
        return true;
      },
    );
  }

  // Every non-screen command surfaces structured details.issues on invalid arguments
  for (const name of Object.keys(commandSchemas)) {
    if (name === 'screen') continue;
    assert.throws(
      () => parseCommand({ command: name, __unexpected_probe__: true }),
      error => {
        assert.equal(error.code, 'INVALID_ARGUMENT', name);
        assert.ok(Array.isArray(error.details?.issues) && error.details.issues.length > 0, `${name} must report details.issues`);
        return true;
      },
    );
  }

  // Secrets in unrecognized keys or raw values are redacted and never leaked
  const apiKey = 'sk-proj-1234567890abcdefghijklmnop';
  const bearer = 'Bearer supersecretvalue12345';
  const secretUrl = 'https://alice:topsecretpass@example.com/login?token=mysecret999';
  assert.throws(
    () => parseCommand({ command: 'goto', url: secretUrl, [apiKey]: bearer }),
    error => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      const serialized = JSON.stringify({ message: error.message, details: error.details });
      assert.equal(serialized.includes(apiKey), false, 'API key must be redacted');
      assert.equal(serialized.includes('supersecretvalue12345'), false, 'Bearer token must not be echoed');
      assert.equal(serialized.includes('topsecretpass'), false, 'URL password must not be echoed');
      assert.equal(serialized.includes('mysecret999'), false, 'URL token must not be echoed');
      assert.ok(serialized.includes('[REDACTED_API_KEY]'));
      return true;
    },
  );

  // Many issues stay strictly bounded in count and message length
  const manySteps = Array.from({ length: 15 }, () => ({ command: 123, extra: true }));
  assert.throws(
    () => parseCommand({ command: 'batch_execute', steps: manySteps }),
    error => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.ok(error.details.issues.length <= 8, `Expected <= 8 issues, got ${error.details.issues.length}`);
      assert.ok(error.message.length <= 600, `Expected message <= 600 chars, got ${error.message.length}`);
      assert.match(error.message, /\+\d+ more/);
      return true;
    },
  );
});

test('parseCLI names failing flags and redacts secret-like values attached to flags', () => {
  assert.throws(
    () => parseCLI(['--unknown-flag']),
    error => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.match(error.message, /--unknown-flag/);
      assert.match(error.message, /See --help\.$/);
      return true;
    },
  );

  const apiKey = 'sk-proj-1234567890abcdefghijklmnop';
  assert.throws(
    () => parseCLI([`--unknown-flag=${apiKey}`]),
    error => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.match(error.message, /--unknown-flag/);
      assert.equal(error.message.includes(apiKey), false, 'secret attached to flag must be redacted');
      assert.match(error.message, /See --help\.$/);
      return true;
    },
  );

  assert.throws(
    () => parseCLI(['--unknown-flag=https://alice:topsecretpass@example.com/?token=mysecret999']),
    error => {
      assert.equal(error.code, 'INVALID_ARGUMENT');
      assert.match(error.message, /--unknown-flag/);
      assert.equal(error.message.includes('topsecretpass'), false, 'URL password must be redacted');
      assert.equal(error.message.includes('mysecret999'), false, 'URL query token must be redacted');
      return true;
    },
  );
});

test('jev-browser --help documents --dry-run for install and in Options', () => {
  const output = execFileSync(process.execPath, [path.join(REPO_ROOT, 'dist/cli.js'), '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
  });
  assert.match(output, /jev-browser install \[BROWSER\] \[--dry-run\]/);
  assert.match(output, /^\s+--dry-run\b/m);
});
