import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { parseCLI } from '../dist/cli-options.js';
import { JevBrowser } from '../dist/index.js';
import { httpServer } from './helpers.mjs';

const isChromium = (process.env.JEV_BROWSER ?? 'chromium') === 'chromium';
let site, cwd, remote, cdpPort;

async function freePort() {
  const server = createNetServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

before(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'jev-launch-options-cdp-'));
  site = await httpServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<p id="environment">cdp</p>');
  });
  if (isChromium) {
    cdpPort = await freePort();
    remote = await chromium.launch({ headless: true, args: [`--remote-debugging-port=${cdpPort}`] });
  }
});

after(async () => {
  await remote?.close();
  await site?.close();
  await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
});

async function optionsFile(value) {
  const path = join(cwd, `options-${randomUUID()}.json`);
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  return path;
}

const invalid = (argv, pattern) =>
  assert.throws(() => parseCLI(argv), error => error.code === 'INVALID_ARGUMENT' && pattern.test(error.message), String(argv));

test('options-file accepts cdpHeaders and rejects a non-string map', async () => {
  const file = await optionsFile({ cdpEndpoint: 'http://127.0.0.1:9222', cdpHeaders: { Authorization: 'Bearer secret-token-value' } });
  const parsed = parseCLI(['snapshot', '--options-file', file]).options;
  assert.equal(parsed.cdpEndpoint, 'http://127.0.0.1:9222');
  assert.deepEqual(parsed.cdpHeaders, { Authorization: 'Bearer secret-token-value' });
  invalid(['snapshot', '--options-file', await optionsFile({ cdpHeaders: { Authorization: 1 } })], /^Invalid --options-file at cdpHeaders/);
  // Misplaced secret-like keys are named without echoing values.
  const misplaced = await optionsFile({ apiKey: 'jev-secret-value', cdpHeaders: { Authorization: 'Bearer leaked' } });
  assert.throws(
    () => parseCLI(['snapshot', '--options-file', misplaced]),
    error =>
      error.code === 'INVALID_ARGUMENT' &&
      /apiKey/.test(error.message) &&
      !error.message.includes('jev-secret-value') &&
      !error.message.includes('Bearer leaked'),
  );
});

test('attaching over CDP to an existing context rejects context options instead of ignoring them', async t => {
  if (!isChromium) { t.skip('CDP requires Chromium'); return; }
  const cdpEndpoint = `http://127.0.0.1:${cdpPort}`;
  for (const options of [{ contextOptions: { viewport: { width: 390, height: 844 } } }, { storageState: { cookies: [], origins: [] } }]) {
    await assert.rejects(
      JevBrowser.launch({ cdpEndpoint, ...options }),
      error => error.code === 'CONFIG' && /existing browser context/.test(error.message),
      JSON.stringify(options),
    );
  }
  // Without context options, attaching still borrows the existing context.
  const core = await JevBrowser.launch({ cdpEndpoint });
  await core.close();
  assert.equal(remote.isConnected(), true);
});

test('cdpHeaders are required to pass an Authorization gate in front of CDP', async t => {
  if (!isChromium) { t.skip('CDP requires Chromium'); return; }
  const token = `Bearer test-${randomUUID()}`;
  let authorizedHits = 0;
  const gate = createHttpServer((req, res) => {
    if (req.headers.authorization !== token) { res.writeHead(401); res.end('unauthorized'); return; }
    authorizedHits += 1;
    const upstream = httpRequest(
      { hostname: '127.0.0.1', port: cdpPort, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${cdpPort}` } },
      up => { res.writeHead(up.statusCode ?? 502, up.headers); up.pipe(res); },
    );
    upstream.on('error', error => { res.writeHead(502); res.end(String(error)); });
    req.pipe(upstream);
  });
  gate.on('upgrade', (req, socket, head) => {
    if (req.headers.authorization !== token) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    authorizedHits += 1;
    const upstream = httpRequest({
      hostname: '127.0.0.1',
      port: cdpPort,
      path: req.url,
      method: 'GET',
      headers: { ...req.headers, host: `127.0.0.1:${cdpPort}`, connection: 'Upgrade', upgrade: 'websocket' },
    });
    upstream.on('upgrade', (upRes, upSocket, upHead) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(upRes.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`);
      if (upHead?.length) socket.write(upHead);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
    });
    upstream.on('error', () => socket.destroy());
    if (head?.length) upstream.write(head);
    upstream.end();
  });
  await new Promise(resolve => gate.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => gate.close(resolve)));
  const gatePort = gate.address().port;
  const cdpEndpoint = `http://127.0.0.1:${gatePort}`;
  await assert.rejects(
    JevBrowser.launch({ cdpEndpoint }),
    error => error.code === 'BROWSER_LAUNCH_FAILED' || error.code === 'CONFIG' || /401|Unauthorized|connect/i.test(String(error.message)),
    'missing headers must fail',
  );
  const core = await JevBrowser.launch({ cdpEndpoint, cdpHeaders: { Authorization: token } });
  t.after(() => core.close());
  assert.ok(authorizedHits >= 1, `gate saw Authorization (hits=${authorizedHits})`);
  assert.equal(JSON.stringify(core).includes(token), false, 'launched JevBrowser must not serialize cdpHeaders token');
  assert.equal(JSON.stringify(core).includes(cdpEndpoint), false, 'launched JevBrowser must not serialize cdpEndpoint');
  await core.goto(site.url);
  const snap = await core.snapshot();
  assert.equal(snap.url.replace(/\/$/, ''), site.url.replace(/\/$/, ''));
});
