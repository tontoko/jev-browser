#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseModuleImports } from './rails/source-scanner.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const examplesRoot = join(repoRoot, 'examples');
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const playwrightBin = join(repoRoot, 'node_modules', '@playwright', 'test', 'cli.js');

const OFFLINE_NODE_EXAMPLES = ['examples/trace-replay.mjs', 'examples/mcp-server.mjs'];
const OFFLINE_PLAYWRIGHT_EXAMPLES = ['examples/semantic.spec.ts'];
const VALID_BROWSERS = new Set(['chromium', 'firefox', 'webkit']);

function discoverExampleFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      found.push(...discoverExampleFiles(full));
    } else if (entry.isFile() && /\.(?:ts|mjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      found.push(full);
    }
  }
  return found.sort((a, b) => a.localeCompare(b));
}

function exportedSpecifiers(pkg) {
  assert.equal(typeof pkg.name, 'string', 'package.json must define name');
  assert.ok(pkg.exports && typeof pkg.exports === 'object', 'package.json must define exports');
  return Object.keys(pkg.exports)
    .map(key => {
      if (key === '.') return pkg.name;
      assert.ok(key.startsWith('./'), `Unexpected package.json export key: ${key}`);
      return `${pkg.name}/${key.slice(2)}`;
    })
    .sort((a, b) => a.localeCompare(b));
}

function checkExportCoverage(exampleFiles, expectedSpecifiers) {
  const imported = new Set();
  for (const file of exampleFiles) {
    const rel = relative(repoRoot, file).replaceAll('\\', '/');
    const parsed = parseModuleImports(rel, readFileSync(file, 'utf8'));
    for (const spec of parsed.all) {
      imported.add(spec);
    }
  }

  const missing = expectedSpecifiers.filter(spec => !imported.has(spec));
  assert.equal(
    missing.length,
    0,
    `Missing example coverage for package.json exports: ${missing.join(', ')}`,
  );
}

const files = discoverExampleFiles(examplesRoot);
assert.ok(files.length > 0, `Expected at least one .ts or .mjs file under ${examplesRoot}`);

const relFiles = files.map(file => relative(repoRoot, file).replaceAll('\\', '/'));
const mjsFiles = relFiles.filter(file => file.endsWith('.mjs'));
const tsFiles = relFiles.filter(file => file.endsWith('.ts'));

const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const expectedExports = exportedSpecifiers(pkg);
checkExportCoverage(files, expectedExports);

execFileSync(
  process.execPath,
  [
    tscBin,
    '--ignoreConfig',
    '--noEmit',
    '--allowJs',
    '--checkJs',
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--target',
    'ES2022',
    '--lib',
    'ES2022,DOM,ESNext.Disposable',
    '--types',
    'node',
    '--skipLibCheck',
    '--strict',
    '--noUncheckedIndexedAccess',
    ...relFiles,
  ],
  { cwd: repoRoot, stdio: 'inherit' },
);

for (const file of mjsFiles) {
  execFileSync(process.execPath, ['--check', resolve(repoRoot, file)], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}

const browserName = process.env.JEV_BROWSER || 'chromium';
assert.ok(
  VALID_BROWSERS.has(browserName),
  `Unsupported JEV_BROWSER="${browserName}". Expected one of: ${[...VALID_BROWSERS].join(', ')}`,
);

const offlineEnv = {
  ...process.env,
  JEV_API_KEY: '',
  TYPESAFE_API_KEY: '',
  JEV_BROWSER: browserName,
};

for (const file of OFFLINE_NODE_EXAMPLES) {
  execFileSync(process.execPath, [resolve(repoRoot, file)], {
    cwd: repoRoot,
    env: offlineEnv,
    stdio: 'inherit',
  });
}

for (const file of OFFLINE_PLAYWRIGHT_EXAMPLES) {
  execFileSync(
    process.execPath,
    [
      playwrightBin,
      'test',
      '--config',
      resolve(repoRoot, 'examples', 'playwright.config.ts'),
      '--browser',
      browserName,
      file,
    ],
    {
      cwd: repoRoot,
      env: offlineEnv,
      stdio: 'inherit',
    },
  );
}

const executedCount = OFFLINE_NODE_EXAMPLES.length + OFFLINE_PLAYWRIGHT_EXAMPLES.length;
console.log(
  `check:examples passed (${files.length} files: ${tsFiles.length} .ts + ${mjsFiles.length} .mjs typechecked strictly; ${mjsFiles.length} .mjs syntax-checked; ${expectedExports.length}/${expectedExports.length} exports covered; ${executedCount} offline examples executed on ${browserName}).`,
);
