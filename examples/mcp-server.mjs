import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { JevBrowser } from '@tontoko/jev-browser';
import { createMcpServer } from '@tontoko/jev-browser/mcp';

const html = `<!doctype html>
<html lang="en">
<body>
  <h1>Pending</h1>
  <button type="button" onclick="document.querySelector('h1').textContent='Updated'">Update</button>
</body>
</html>`;

const httpServer = createServer((_req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(html);
});

await new Promise(resolve => {
  httpServer.listen(0, '127.0.0.1', () => resolve(undefined));
});

const address = httpServer.address();
assert.ok(address && typeof address === 'object', 'Expected local fixture server address');
const url = `http://127.0.0.1:${address.port}/`;

/** @type {JevBrowser | undefined} */
let browser;
const mcpServer = createMcpServer(
  async () => {
    browser ??= await JevBrowser.launch();
    return browser;
  },
  { toolProfile: 'compact' },
);

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'jev-browser-mcp-example', version: '1.0.0' });

try {
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);

  const { tools } = await client.listTools();
  const toolNames = tools.map(tool => tool.name);
  assert.ok(toolNames.includes('browser_goto'), 'Expected browser_goto tool');
  assert.ok(toolNames.includes('browser_click'), 'Expected browser_click tool');
  assert.ok(toolNames.includes('browser_query'), 'Expected browser_query tool');
  assert.equal(browser, undefined, 'Lazy browser factory should not launch before tool execution');

  const gotoResult = await client.callTool({ name: 'browser_goto', arguments: { url } });
  assert.notEqual(gotoResult.isError, true, JSON.stringify(gotoResult));

  const clickResult = await client.callTool({ name: 'browser_click', arguments: { target: 'button' } });
  assert.notEqual(clickResult.isError, true, JSON.stringify(clickResult));

  const assertResult = await client.callTool({
    name: 'browser_query',
    arguments: {
      command: 'assert',
      args: { target: 'h1', property: 'text', expected: 'Updated' },
    },
  });
  assert.notEqual(assertResult.isError, true, JSON.stringify(assertResult));

  console.log(JSON.stringify({ ok: true, toolsRegistered: toolNames.length }));
} finally {
  await client.close();
  await mcpServer.close();
  await browser?.close();
  httpServer.closeAllConnections();
  await new Promise(resolve => {
    httpServer.close(() => resolve(undefined));
  });
}
