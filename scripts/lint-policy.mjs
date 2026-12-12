#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  PROD_MAX_LINES,
  TEST_MAX_LINES,
  checkRepoLongFileRatchet,
  loadLongFileBaseline,
  validateLongFileBaseline,
} from './rails/long-file-ratchet.mjs';
import { findLintSuppressions, trackedFiles } from './rails/source-scanner.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const failures = [];

function runSelfChecks() {
  const templateBypass = 'const msg = `hello ${/* @ts-ignore */ 1}`;';
  assert.equal(
    findLintSuppressions('synthetic/template.ts', templateBypass).length,
    1,
    'mutation check: must catch suppression inside template expression',
  );

  const regexBypass = "function f() { return /'/; // biome-ignore lint/suspicious/noExplicitAny: bypass\n}";
  assert.equal(
    findLintSuppressions('synthetic/regex.ts', regexBypass).length,
    1,
    'mutation check: must catch suppression after keyword-preceded regex literal',
  );

  const stringLiteral = "const ok = '// @ts-ignore biome-ignore eslint-disable oxlint-disable';";
  assert.equal(
    findLintSuppressions('synthetic/string.ts', stringLiteral).length,
    0,
    'mutation check: must not flag suppression text inside string literals',
  );

  assert.throws(
    () => validateLongFileBaseline({ limits: { prod: PROD_MAX_LINES + 1, test: TEST_MAX_LINES }, longFile: {} }),
    /limits\.prod/,
    'mutation check: must reject inflated limits.prod',
  );
  assert.throws(
    () => validateLongFileBaseline({ limits: { prod: PROD_MAX_LINES, test: TEST_MAX_LINES + 1 }, longFile: {} }),
    /limits\.test/,
    'mutation check: must reject inflated limits.test',
  );
  assert.throws(
    () => loadLongFileBaseline(path.join(REPO_ROOT, 'lint-rules', 'missing-long-file-baseline.json')),
    /Missing long-file baseline/,
    'mutation check: must reject missing baseline file',
  );
  const validLimits = { prod: PROD_MAX_LINES, test: TEST_MAX_LINES };
  for (const [label, mutated] of [
    ['NaN value', { limits: validLimits, longFile: { 'src/a.ts': Number.NaN } }],
    ['Infinity value', { limits: validLimits, longFile: { 'src/a.ts': Number.POSITIVE_INFINITY } }],
    ['non-numeric string value', { limits: validLimits, longFile: { 'src/a.ts': '480' } }],
    ['negative integer value', { limits: validLimits, longFile: { 'src/a.ts': -1 } }],
    ['array longFile', { limits: validLimits, longFile: [] }],
    ['array entry value', { limits: validLimits, longFile: { 'src/a.ts': [480] } }],
  ]) {
    assert.throws(
      () => validateLongFileBaseline(mutated),
      /longFile/,
      `mutation check: must reject invalid longFile (${label})`,
    );
  }
}

try {
  runSelfChecks();
} catch (error) {
  failures.push(`self-check: ${error instanceof Error ? error.message : String(error)}`);
}

const files = trackedFiles(
  REPO_ROOT,
  rel => /^(?:src|scripts|test|examples)\/.*\.[cm]?[jt]s$/.test(rel) && !rel.endsWith('.d.ts'),
);

for (const file of files) {
  const hits = findLintSuppressions(file, readFileSync(path.join(REPO_ROOT, file), 'utf8'));
  for (const hit of hits) {
    failures.push(`lint-suppression: ${hit.file}:${hit.line}: ${hit.text}`);
  }
}

try {
  const ratchet = checkRepoLongFileRatchet(REPO_ROOT);
  for (const msg of ratchet.growth) failures.push(`long-file-growth: ${msg}`);
  for (const msg of ratchet.drift) failures.push(`long-file-drift: ${msg}`);

  if (failures.length > 0) {
    console.error('Lint policy checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
    process.exit(1);
  }

  console.log(
    `lint:policy passed (${files.length} src/scripts/test/examples files checked for zero suppressions, ${ratchet.fileCount} files checked by long-file ratchet, self-checks verified).`,
  );
} catch (error) {
  failures.push(`long-file-ratchet: ${error instanceof Error ? error.message : String(error)}`);
  console.error('Lint policy checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}
