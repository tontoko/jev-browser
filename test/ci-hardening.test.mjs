import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildNpmInstallArgs,
  isTransientNpmError,
  resolveNpmCacheDir,
  runNpmInstall,
} from '../scripts/npm-install.mjs';
import { classifyTestSource, defaultConcurrency, partitionTestFiles } from '../scripts/test.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_DIR = join(REPO_ROOT, 'test');

test('partitionTestFiles covers all test/*.test.mjs files with disjoint unit and browser tiers', () => {
  const all = readdirSync(TEST_DIR)
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `test/${name}`);
  const { unit, browser } = partitionTestFiles(TEST_DIR);

  assert.ok(unit.length > 0, 'expected pure unit test files');
  assert.ok(browser.length > 0, 'expected browser/daemon test files');
  assert.equal(unit.length + browser.length, all.length);
  assert.deepEqual([...unit, ...browser].sort(), all);

  const unitSet = new Set(unit);
  for (const file of browser) {
    assert.equal(unitSet.has(file), false, `${file} must not appear in both tiers`);
  }
});

test('concurrent unit tier never binds fixed non-zero ports or unisolated JEV_SESSION_DIR', () => {
  const { unit } = partitionTestFiles(TEST_DIR);
  for (const rel of unit) {
    const source = readFileSync(join(REPO_ROOT, rel), 'utf8');
    for (const match of source.matchAll(/\.listen\(([^)]+)\)/g)) {
      assert.match(match[1], /^\s*0\b/, `${rel} binds a fixed port: .listen(${match[1]})`);
    }
    if (source.includes('JEV_SESSION_DIR')) {
      assert.ok(source.includes('mkdtemp'), `${rel} uses JEV_SESSION_DIR without mkdtemp isolation`);
    }
  }
});

test('classifyTestSource and defaultConcurrency return bounded per-OS settings', () => {
  assert.equal(classifyTestSource("import { engine } from './helpers.mjs';"), 'unit');
  assert.equal(classifyTestSource("import { fixtureBrowser } from './helpers.mjs';"), 'browser');
  assert.equal(classifyTestSource("import { chromium } from 'playwright-core';"), 'browser');
  assert.equal(classifyTestSource('await JevBrowser.launch();'), 'browser');

  assert.deepEqual(defaultConcurrency({ platform: 'linux', browser: 'chromium', cpus: 8, env: {} }), {
    unit: 4,
    browser: 3,
  });
  assert.deepEqual(defaultConcurrency({ platform: 'linux', browser: 'firefox', cpus: 4, env: {} }), {
    unit: 4,
    browser: 2,
  });
  assert.deepEqual(defaultConcurrency({ platform: 'darwin', browser: 'chromium', cpus: 4, env: {} }), {
    unit: 4,
    browser: 2,
  });
  assert.deepEqual(defaultConcurrency({ platform: 'win32', browser: 'chromium', cpus: 4, env: {} }), {
    unit: 4,
    browser: 2,
  });
  assert.deepEqual(
    defaultConcurrency({
      platform: 'linux',
      browser: 'chromium',
      cpus: 4,
      env: { JEV_UNIT_CONCURRENCY: '2', JEV_BROWSER_CONCURRENCY: '1' },
    }),
    { unit: 2, browser: 1 },
  );
});

test('npm-install helper builds offline-first cached args and retries only transient failures', async () => {
  assert.equal(resolveNpmCacheDir({ npm_config_cache: '/tmp/shared-npm-cache' }), resolve('/tmp/shared-npm-cache'));
  assert.equal(
    resolveNpmCacheDir({ LOCALAPPDATA: 'C:\\Users\\ci\\AppData\\Local' }, 'win32', 'C:\\Users\\ci'),
    join('C:\\Users\\ci\\AppData\\Local', 'npm-cache'),
  );
  assert.equal(resolveNpmCacheDir({}, 'linux', '/home/ci'), join('/home/ci', '.npm'));

  const args = buildNpmInstallArgs('/usr/bin/npm', ['pkg.tgz'], {
    extraFlags: ['--omit=optional'],
    cacheDir: '/tmp/npm-cache',
  });
  assert.deepEqual(args, [
    '/usr/bin/npm',
    'install',
    '--prefer-offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--cache',
    '/tmp/npm-cache',
    '--omit=optional',
    'pkg.tgz',
  ]);

  assert.equal(isTransientNpmError(new Error('Process timed out')), true);
  assert.equal(isTransientNpmError(new Error('npm error code ETIMEDOUT')), true);
  assert.equal(isTransientNpmError(new Error('503 Service Unavailable')), true);
  assert.equal(isTransientNpmError(new Error('npm error code E404')), false);
  assert.equal(isTransientNpmError(new Error('npm error code ERESOLVE')), false);

  const delays = [];
  let calls = 0;
  const result = await runNpmInstall(
    async passedArgs => {
      calls += 1;
      assert.ok(passedArgs.includes('--prefer-offline'));
      assert.ok(passedArgs.includes('--cache'));
      if (calls < 3) throw new Error('npm error code ECONNRESET');
      return { ok: true };
    },
    '/usr/bin/npm',
    ['pkg.tgz'],
    {
      env: { npm_config_cache: '/tmp/shared-cache' },
      maxAttempts: 3,
      baseDelayMs: 100,
      sleep: async ms => {
        delays.push(ms);
      },
    },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [100, 200]);

  let permanentCalls = 0;
  await assert.rejects(
    runNpmInstall(
      async () => {
        permanentCalls += 1;
        throw new Error('npm error code E404 Not Found');
      },
      '/usr/bin/npm',
      ['missing-pkg'],
      {
        env: { npm_config_cache: '/tmp/shared-cache' },
        maxAttempts: 3,
        baseDelayMs: 100,
        sleep: async () => {},
      },
    ),
    /E404/,
  );
  assert.equal(permanentCalls, 1);
});

test('ci.yml preserves lint gating, npm and Playwright caches, and protect-main contracts', () => {
  const workflow = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /^\s*verify:\n\s+needs:\s*\[lint\]/m);
  assert.equal(workflow.includes('package-manager-cache: false'), false);
  assert.match(workflow, /uses:\s*actions\/cache@[0-9a-f]{40}/);
  assert.match(workflow, /playwright install --with-deps \$\{\{ steps\.playwright-meta\.outputs\.browsers \}\}/);
  assert.match(workflow, /playwright install-deps \$\{\{ steps\.playwright-meta\.outputs\.browsers \}\}/);
  assert.equal(workflow.includes('playwright install --with-deps chromium ${{ matrix.browser }}'), false);
  assert.match(workflow, /name:\s*Lint/);
  assert.match(workflow, /package-ubuntu-24\.04-node24-chromium/);
});
