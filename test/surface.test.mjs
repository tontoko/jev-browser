import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sdk from '../dist/index.js';
import '../dist/mcp.js';
import '../dist/playwright.js';
import * as trace from '../dist/trace.js';
test('SDK exposes the shared browser core and Jev decision engine', () => {
  assert.equal(typeof sdk.JevBrowser, 'function');
  assert.equal(typeof sdk.JevDecisionEngine, 'function');
  assert.equal(typeof trace.replayTrace, 'function');
  assert.equal(typeof trace.validateTrace, 'function');
  assert.equal(typeof trace.validateOracleCheck, 'function');
  assert.equal(typeof trace.createFaultScope, 'function');
});
test('public entry points never load Playwright Test into the caller process', async () => {
  assert.equal(process.__pw_initiator__, undefined);
  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  for (const entry of await readdir(dist, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.c?js$/.test(entry.name)) continue;
    const full = path.join(entry.parentPath, entry.name);
    assert.doesNotMatch(await readFile(full, 'utf8'), /['"`](?:@playwright\/test|playwright\/test)(?:\/[^'"`]*)?['"`]/, path.relative(dist, full));
  }
});
