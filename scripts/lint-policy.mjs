#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  PROD_MAX_LINES,
  TEST_MAX_LINES,
  checkRepoLongFileRatchet,
  validateLongFileBaseline,
} from './rails/long-file-ratchet.mjs';
import { findLintSuppressions, findWaitForTimeoutCalls, trackedFiles } from './rails/source-scanner.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const TEST_FILE_RE = /^test\/[^/]+\.test\.mjs$/;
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

  const waitForTimeoutCall = 'async function t(page) { await page.waitForTimeout(100); }';
  assert.equal(
    findWaitForTimeoutCalls('test/synthetic.test.mjs', waitForTimeoutCall).length,
    1,
    'mutation check: must catch page.waitForTimeout(100) in test files',
  );

  const waitForTimeoutVariants = "async function t(page) { await page?.waitForTimeout(50); await page['waitForTimeout'](50); }";
  assert.equal(
    findWaitForTimeoutCalls('test/synthetic.test.mjs', waitForTimeoutVariants).length,
    2,
    'mutation check: must catch optional-chained and bracketed waitForTimeout calls',
  );

  const waitForTimeoutIgnored = "const note = 'page.waitForTimeout(100)';\n// page.waitForTimeout(100)\n";
  assert.equal(
    findWaitForTimeoutCalls('test/synthetic.test.mjs', waitForTimeoutIgnored).length,
    0,
    'mutation check: must ignore waitForTimeout in string literals and comments',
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

let testFilesChecked = 0;
for (const file of files) {
  const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
  const hits = findLintSuppressions(file, source);
  for (const hit of hits) {
    failures.push(`lint-suppression: ${hit.file}:${hit.line}: ${hit.text}`);
  }
  if (TEST_FILE_RE.test(file)) {
    testFilesChecked += 1;
    for (const hit of findWaitForTimeoutCalls(file, source)) {
      failures.push(
        `no-wait-for-timeout: ${hit.file}:${hit.line}: ${hit.text} (use a deterministic condition wait such as waitUntil() instead of waitForTimeout)`,
      );
    }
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
    `lint:policy passed (${files.length} src/scripts/test/examples files checked for zero suppressions, ${testFilesChecked} test files checked for zero waitForTimeout, ${ratchet.fileCount} files checked by long-file ratchet, self-checks verified).`,
  );
} catch (error) {
  failures.push(`long-file-ratchet: ${error instanceof Error ? error.message : String(error)}`);
  console.error('Lint policy checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}
