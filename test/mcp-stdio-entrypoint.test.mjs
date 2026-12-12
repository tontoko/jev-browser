import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { version } from '../dist/version.js';

const mcpEntry = fileURLToPath(new URL('../dist/mcp-stdio.js', import.meta.url));
const cliEntry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const offlineEnv = { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' };

function runEntry(entry, args) {
  return spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    env: offlineEnv,
  });
}

test('dist/mcp-stdio.js invalid startup flags exit 1 with empty stdout and redacted JSON on stderr', () => {
  for (const args of [['--tool-profile', 'bogus'], ['--bogus-flag']]) {
    const result = runEntry(mcpEntry, args);
    assert.equal(result.status, 1, `expected exit 1 for ${args.join(' ')}`);
    assert.equal(result.stdout, '', `expected empty stdout for ${args.join(' ')}`);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.code, 'INVALID_ARGUMENT');
    assert.equal(typeof parsed.message, 'string');
    assert.ok(parsed.message.length > 0);
  }
});

test('dist/cli.js mcp invalid startup flags exit 1 with empty stdout and redacted JSON on stderr', () => {
  for (const args of [
    ['mcp', '--bogus-flag'],
    ['mcp', '--tool-profile', 'bogus'],
    ['--tool-profile', 'bogus', 'mcp'],
  ]) {
    const result = runEntry(cliEntry, args);
    assert.equal(result.status, 1, `expected exit 1 for ${args.join(' ')}`);
    assert.equal(result.stdout, '', `expected empty stdout for ${args.join(' ')}`);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.code, 'INVALID_ARGUMENT');
    assert.equal(typeof parsed.message, 'string');
    assert.ok(parsed.message.length > 0);
  }
});

test('MCP mode rejects stray positional arguments on stderr and guides callers to --url', () => {
  for (const [entry, args] of [
    [mcpEntry, ['https://example.com']],
    [cliEntry, ['mcp', 'https://example.com']],
  ]) {
    const result = runEntry(entry, args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.code, 'INVALID_ARGUMENT');
    assert.match(parsed.message, /--url https:\/\/example\.com/);
  }
});

test('MCP mode redacts secrets in rejected positional arguments on stderr', () => {
  const secretKey = 'sk-proj-abcdefghijklmnop123456';
  const result = runEntry(mcpEntry, [`https://alice:topsecret@example.com/?api_key=${secretKey}`]);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.includes('alice:topsecret'), false, 'URL credentials must be redacted');
  assert.equal(result.stderr.includes(secretKey), false, 'API key must be redacted');
  const parsed = JSON.parse(result.stderr.trim());
  assert.equal(parsed.code, 'INVALID_ARGUMENT');
});

test('StdioClientTransport surfaces structured stderr diagnostics when dist/mcp-stdio.js fails startup', async t => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry, '--tool-profile', 'bogus'],
    env: offlineEnv,
    stderr: 'pipe',
  });
  const stderrChunks = [];
  const client = new Client({ name: 'mcp-stdio-diag-test', version: '1' });
  t.after(async () => {
    await client.close().catch(() => undefined);
  });

  // Attach stderr listener once transport starts spawning.
  const connectPromise = client.connect(transport);
  transport.stderr?.on('data', chunk => stderrChunks.push(String(chunk)));

  await assert.rejects(connectPromise);
  // Allow any buffered stderr chunk to flush.
  await new Promise(resolve => setTimeout(resolve, 50));

  const stderrText = stderrChunks.join('').trim();
  assert.ok(stderrText.length > 0, 'StdioClientTransport stderr must not be empty on startup error');
  const parsed = JSON.parse(stderrText);
  assert.equal(parsed.code, 'INVALID_ARGUMENT');
  assert.match(parsed.message, /--tool-profile/);
});

test('dist/mcp-stdio.js handles --help and --version explicitly on stdout', () => {
  const ver = runEntry(mcpEntry, ['--version']);
  assert.equal(ver.status, 0);
  assert.equal(ver.stdout.trim(), version);
  assert.equal(ver.stderr, '');

  const help = runEntry(mcpEntry, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /jev-browser-mcp/);
  assert.match(help.stdout, /--url URL/);
  assert.equal(help.stderr, '');
});

test('dist/mcp-stdio.js connects cleanly via StdioClientTransport and lists tools', async t => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpEntry, '--tool-profile', 'minimal'],
    env: offlineEnv,
    stderr: 'pipe',
  });
  const stderrChunks = [];
  const client = new Client({ name: 'mcp-stdio-happy-test', version: '1' });
  t.after(async () => {
    await client.close();
  });
  const connectPromise = client.connect(transport);
  transport.stderr?.on('data', chunk => stderrChunks.push(String(chunk)));
  await connectPromise;
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map(tool => tool.name).sort(),
    ['browser_close', 'browser_execute', 'browser_query', 'browser_tools'],
  );
  assert.equal(stderrChunks.join(''), '');
});
