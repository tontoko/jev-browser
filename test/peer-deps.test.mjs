import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('Playwright and zod are peer dependencies the caller shares, not bundled copies', () => {
  assert.equal(pkg.dependencies?.playwright, undefined);
  assert.equal(pkg.dependencies?.['playwright-core'], undefined);
  assert.equal(pkg.dependencies?.zod, undefined);
  assert.deepEqual(pkg.peerDependencies, { '@cloudflare/playwright': '^1.3.6', 'playwright-core': '>=1.62.0 <2', zod: '^4.2.0' });
  assert.deepEqual(pkg.peerDependenciesMeta, { '@cloudflare/playwright': { optional: true } });
  assert.match(pkg.devDependencies['@cloudflare/playwright'], /^\d+\.\d+\.\d+$/);
  assert.match(pkg.devDependencies['playwright-core'], /^\d+\.\d+\.\d+$/);
  assert.match(pkg.devDependencies['@playwright/test'], /^\d+\.\d+\.\d+$/);
  assert.match(pkg.devDependencies.zod, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.devDependencies.playwright, undefined);
});

test('lockstep dependency pairs stay pinned to identical exact versions', () => {
  assert.match(pkg.devDependencies['playwright-core'], /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.devDependencies['playwright-core'], pkg.devDependencies['@playwright/test']);
  assert.match(pkg.dependencies['@modelcontextprotocol/server'], /^\d+\.\d+\.\d+$/);
  assert.match(pkg.devDependencies['@modelcontextprotocol/client'], /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.dependencies['@modelcontextprotocol/server'], pkg.devDependencies['@modelcontextprotocol/client']);
});

test('source imports playwright-core, never the playwright package', async () => {
  const dir = fileURLToPath(new URL('../src/', import.meta.url));
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(dir, full);
    const source = await readFile(full, 'utf8');
    assert.doesNotMatch(source, /['"]playwright(?:\/[^'"]*)?['"]/, `${rel} imports playwright`);
  }
});

test('an unsupported playwright-core is a CONFIG error naming the supported range', async () => {
  const { assertPlaywrightCore, playwrightCoreVersion } = await import('../dist/playwright-core-version.js');
  assert.equal(playwrightCoreVersion(), createRequire(import.meta.url)('playwright-core/package.json').version);
  for (const version of ['1.62.0', '1.63.0', '1.99.3', '1.64.0-alpha-2026-09-01']) assert.doesNotThrow(() => assertPlaywrightCore(version), version);
  for (const version of ['1.61.9', '1.49.0', '0.63.0', '2.0.0', 'garbage']) {
    assert.throws(() => assertPlaywrightCore(version), error => {
      assert.equal(error.name, 'BrowserError'); assert.equal(error.code, 'CONFIG');
      assert.match(error.message, /playwright-core >=1\.62\.0 <2/); assert.ok(error.message.includes(version));
      return true;
    }, version);
  }
  assert.doesNotThrow(() => assertPlaywrightCore());
});
