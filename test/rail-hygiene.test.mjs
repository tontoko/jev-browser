import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import {
  checkRepoLongFileRatchet,
  evaluateLongFileRatchet,
} from '../scripts/rails/long-file-ratchet.mjs';
import {
  findDebugConsole,
  findLintSuppressions,
  findTypeEscapes,
  trackedFiles,
} from '../scripts/rails/source-scanner.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const BIOME_IGNORE = ['biome', 'ignore'].join('-');
const ESLINT_DISABLE = ['eslint', 'disable'].join('-');
const OXLINT_DISABLE = ['oxlint', 'disable'].join('-');
const TS_IGNORE = ['@ts', 'ignore'].join('-');
const TS_EXPECT_ERROR = ['@ts', 'expect', 'error'].join('-');

describe('Polku-style code hygiene rails', () => {
  test('zero lint suppression directives across tracked src/ and scripts/', () => {
    const files = trackedFiles(
      REPO_ROOT,
      rel => /^(?:src|scripts)\/.*\.[cm]?[jt]s$/.test(rel) && !rel.endsWith('.d.ts'),
    );
    assert.ok(files.length >= 50, `expected >= 50 tracked source/script files, got ${files.length}`);

    const violations = files.flatMap(file =>
      findLintSuppressions(file, readFileSync(path.join(REPO_ROOT, file), 'utf8')),
    );
    assert.deepEqual(violations, []);
  });

  test('mutation check: lint-suppression scanner catches line, block, range, and ts directives', () => {
    const lineDirective = `// ${OXLINT_DISABLE}-next-line no-unused-vars\nexport const a = 1;`;
    const blockDirective = `/* ${ESLINT_DISABLE} no-explicit-any */\nexport const b = 2;`;
    const rangeDirective = `// ${BIOME_IGNORE}-start lint/suspicious/noExplicitAny\nexport const c = 3;\n// ${BIOME_IGNORE}-end lint/suspicious/noExplicitAny`;
    const tsDirective = `export function f() {\n  // ${TS_EXPECT_ERROR} reason\n  return 1;\n}`;
    const tsIgnore = `// ${TS_IGNORE}\nexport const d = 4;`;

    assert.equal(findLintSuppressions('fixture.ts', lineDirective).length, 1);
    assert.equal(findLintSuppressions('fixture.ts', blockDirective).length, 1);
    assert.equal(findLintSuppressions('fixture.ts', rangeDirective).length, 2);
    assert.equal(findLintSuppressions('fixture.ts', tsDirective).length, 1);
    assert.equal(findLintSuppressions('fixture.ts', tsIgnore).length, 1);
    assert.deepEqual(
      findLintSuppressions('fixture.ts', `const msg = "${BIOME_IGNORE} inside string literal";`),
      [],
    );
  });

  test('zero explicit any type escapes across tracked src/', () => {
    const files = trackedFiles(REPO_ROOT, rel => /^src\/.*\.ts$/.test(rel) && !rel.endsWith('.d.ts'));
    assert.ok(files.length >= 50);

    const escapes = files.flatMap(file =>
      findTypeEscapes(file, readFileSync(path.join(REPO_ROOT, file), 'utf8')),
    );
    assert.deepEqual(escapes, []);
  });

  test('mutation check: type-escape scanner flags planted as any / : any and ignores prose comments', () => {
    assert.equal(findTypeEscapes('a.ts', 'export const x = (v as any).foo;').length, 1);
    assert.equal(findTypeEscapes('a.ts', 'export function g(x: any) { return x; }').length, 1);
    assert.equal(findTypeEscapes('a.ts', 'export const y = <any>foo;').length, 1);
    assert.deepEqual(
      findTypeEscapes('a.ts', '/* judged by the same rules as any request */\nexport const s = "as any";'),
      [],
    );
  });

  test('zero stray console.log / console.debug / debugger in src/', () => {
    const files = trackedFiles(REPO_ROOT, rel => /^src\/.*\.ts$/.test(rel) && !rel.endsWith('.d.ts'));
    const hits = files.flatMap(file =>
      findDebugConsole(file, readFileSync(path.join(REPO_ROOT, file), 'utf8')),
    );
    assert.deepEqual(hits, []);
  });

  test('mutation check: debug-console scanner catches planted console.log and debugger', () => {
    assert.equal(findDebugConsole('a.ts', 'export const f = () => { console.log(1); };').length, 1);
    assert.equal(findDebugConsole('a.ts', 'export const f = () => { debugger; };').length, 1);
    assert.deepEqual(
      findDebugConsole('a.ts', 'export const f = () => { console.error("ok"); return "console.log(1)"; };'),
      [],
    );
  });

  test('long-file downward ratchet: zero growth and zero baseline drift across repo', () => {
    const result = checkRepoLongFileRatchet(REPO_ROOT);
    assert.ok(result.fileCount >= 150, `expected >= 150 tracked code files, got ${result.fileCount}`);
    assert.deepEqual(result.growth, []);
    assert.deepEqual(result.drift, []);
  });

  test('mutation check: long-file ratchet fails on new bloat, baseline growth, and baseline drift', () => {
    const baseline = { limits: { prod: 600, test: 750 }, longFile: { 'src/browser.ts': 1393 } };

    const newBloat = evaluateLongFileRatchet(
      new Map([['src/new-monolith.ts', 601], ['src/browser.ts', 1393]]),
      baseline,
    );
    assert.equal(newBloat.growth.length, 1);
    assert.equal(newBloat.drift.length, 0);

    const baselineGrowth = evaluateLongFileRatchet(
      new Map([['src/browser.ts', 1394]]),
      baseline,
    );
    assert.equal(baselineGrowth.growth.length, 1);

    const baselineDrift = evaluateLongFileRatchet(
      new Map([['src/browser.ts', 1350]]),
      baseline,
    );
    assert.equal(baselineDrift.growth.length, 0);
    assert.equal(baselineDrift.drift.length, 1);

    const clean = evaluateLongFileRatchet(
      new Map([['src/ok.ts', 599], ['test/ok.test.mjs', 749], ['src/browser.ts', 1393]]),
      baseline,
    );
    assert.deepEqual(clean, { growth: [], drift: [] });
  });
});
