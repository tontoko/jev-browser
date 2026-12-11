#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const examplesRoot = join(repoRoot, 'examples');
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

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

const files = discoverExampleFiles(examplesRoot);
assert.ok(files.length > 0, `Expected at least one .ts or .mjs file under ${examplesRoot}`);

const relFiles = files.map(file => relative(repoRoot, file));
const mjsFiles = relFiles.filter(file => file.endsWith('.mjs'));
const tsFiles = relFiles.filter(file => file.endsWith('.ts'));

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

console.log(
  `check:examples passed (${files.length} files: ${tsFiles.length} .ts + ${mjsFiles.length} .mjs typechecked strictly; ${mjsFiles.length} .mjs syntax-checked).`,
);
