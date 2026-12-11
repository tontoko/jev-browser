#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// Explicit sorted files avoid platform-specific shell glob expansion on Windows/Node 22.
const files = readdirSync(new URL('../test/', import.meta.url))
  .filter(name => name.startsWith('rail-') && name.endsWith('.test.mjs'))
  .sort()
  .map(name => `test/${name}`);

if (files.length === 0) {
  console.error('check:rails failed: no test/rail-*.test.mjs files discovered.');
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ['--test', ...(process.env.CI ? ['--test-reporter=tap'] : []), ...process.argv.slice(2), ...files],
  {
    stdio: 'inherit',
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
