import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

function runNode(directory, env, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: directory,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Installed export check timed out\n${stdout.slice(-4000)}\n${stderr.slice(-4000)}`));
    }, 60_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Installed export check failed (${code})\n${stdout}\n${stderr}`));
      else resolve({ stdout, stderr });
    });
  });
}

function toPackageSpecifier(packageName, subpath) {
  if (subpath === '.') return packageName;
  assert.ok(subpath.startsWith('./'), `Unexpected export subpath format: ${subpath}`);
  return `${packageName}/${subpath.slice(2)}`;
}

export async function checkInstalledExports(pkgDir, consumerDir, env) {
  const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const packageName = manifest.name;
  assert.equal(typeof packageName, 'string', 'Installed package.json must declare a package name.');

  const bins = manifest.bin && typeof manifest.bin === 'object' ? Object.entries(manifest.bin) : [];
  assert.ok(bins.length > 0, 'Installed package.json must declare at least one binary.');
  const checkedBins = [];
  for (const [binName, binTarget] of bins) {
    assert.equal(typeof binTarget, 'string', `Binary target for ${binName} must be a string.`);
    await access(join(pkgDir, binTarget));
    if (process.platform !== 'win32') {
      await access(join(consumerDir, 'node_modules', '.bin', binName), constants.X_OK);
    }
    checkedBins.push(binName);
  }

  const exportsMap = manifest.exports && typeof manifest.exports === 'object' ? manifest.exports : {};
  const subpaths = Object.keys(exportsMap);
  assert.ok(subpaths.length > 0, 'Installed package.json must declare at least one export subpath.');
  const specifiers = subpaths.map(subpath => toPackageSpecifier(packageName, subpath));

  const offlineEnv = { ...env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' };

  // Verify ./workers in an isolated subprocess without importing playwright-core or Node CLI/MCP entrypoints.
  if (Object.hasOwn(exportsMap, './workers')) {
    const workersSpecifier = toPackageSpecifier(packageName, './workers');
    await runNode(consumerDir, offlineEnv, [
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        const workers = await import(${JSON.stringify(workersSpecifier)});
        assert.equal(typeof workers.attachBrowserRunPage, 'function');
        assert.equal(typeof workers.launchBrowserRun, 'function');
        assert.equal(typeof workers.BrowserError, 'function');
        await assert.rejects(
          workers.launchBrowserRun({}),
          error => error instanceof workers.BrowserError && error.code === 'CONFIG',
          'launchBrowserRun must reject with BrowserError(CONFIG) when @cloudflare/playwright is absent',
        );
      `,
    ]);
  }

  // Dynamically import every declared subpath export and exercise ./mcp offline.
  await runNode(consumerDir, offlineEnv, [
    '--input-type=module',
    '-e',
    `
      import assert from 'node:assert/strict';
      const specifiers = ${JSON.stringify(specifiers)};
      const loaded = new Map();
      for (const specifier of specifiers) {
        const mod = await import(specifier);
        assert.ok(mod && typeof mod === 'object', 'Expected module object for ' + specifier);
        assert.ok(Object.keys(mod).length > 0, 'Expected non-empty exports for ' + specifier);
        loaded.set(specifier, mod);
      }
      const mcp = loaded.get(${JSON.stringify(toPackageSpecifier(packageName, './mcp'))});
      if (mcp) {
        assert.equal(typeof mcp.createMcpServer, 'function');
        let factoryCalled = false;
        const server = mcp.createMcpServer(async () => {
          factoryCalled = true;
          throw new Error('Lazy factory must not be invoked during createMcpServer instantiation');
        });
        assert.equal(typeof server.connect, 'function');
        assert.equal(typeof server.close, 'function');
        assert.equal(factoryCalled, false);
        await server.close();
      }
      const trace = loaded.get(${JSON.stringify(toPackageSpecifier(packageName, './trace'))});
      assert.ok(trace, 'Expected ./trace subpath export to be loaded');
      for (const fnName of [
        'parseTrace',
        'replayTrace',
        'ActorSessionPool',
        'TraceFaultScope',
        'createFaultScope',
        'diffStates',
        'formatTraceFailure',
        'sanitizeFailure',
        'sanitizeUrl',
        'normalizeTraceFaults',
        'faultLookupKey',
      ]) {
        assert.equal(typeof trace[fnName], 'function', 'Expected ./trace export ' + fnName + ' to be a function');
      }
      assert.equal(typeof trace.DEFAULT_ACTOR_ID, 'string');
      assert.equal(typeof trace.DEFAULT_MAX_TRACE_STEPS, 'number');
      const parsed = trace.parseTrace({
        init: { count: 0 },
        steps: [{ action: 'increment', kind: 'action', state: { count: 1 } }],
      });
      assert.equal(parsed.steps.length, 1);
      const scope = trace.createFaultScope();
      assert.ok(scope instanceof trace.TraceFaultScope);
      let cleaned = false;
      scope.addDisposer(() => { cleaned = true; }, 'installed-export-smoke');
      assert.equal(scope.size, 1);
      const cleanup = await scope.dispose();
      assert.equal(cleanup.status, 'clean');
      assert.equal(cleanup.cleaned, 1);
      assert.equal(cleaned, true);
      assert.equal(scope.disposed, true);
    `,
  ]);

  return {
    checkedBins,
    checkedExports: subpaths,
    installedExportsAndBins: true,
  };
}
