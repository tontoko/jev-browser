import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const sdkPkg = join(repoRoot, 'node_modules', '@typesafe-ai', 'sdk', 'package.json');
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

test('owned decision types are bidirectionally compatible with @typesafe-ai/sdk', t => {
  if (!existsSync(sdkPkg)) {
    t.skip('@typesafe-ai/sdk is not installed in node_modules');
    return;
  }
  const result = spawnSync(
    process.execPath,
    [
      tscBin,
      '--ignoreConfig',
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--target',
      'ES2022',
      '--lib',
      'ES2022,DOM,DOM.Iterable,ESNext.Disposable',
      '--types',
      'node',
      'test/fixtures/decision-type-compat.ts',
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
