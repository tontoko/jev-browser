import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  PROD_MAX_LINES,
  TEST_MAX_LINES,
  checkRepoLongFileRatchet,
  evaluateLongFileRatchet,
  lineLimitForPath,
  loadLongFileBaseline,
  validateLongFileBaseline,
} from '../scripts/rails/long-file-ratchet.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function makeTempGitRepo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'jev-ratchet-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function writeTracked(repoRoot, relPath, content) {
  const full = path.join(repoRoot, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  execFileSync('git', ['add', relPath], { cwd: repoRoot });
}

function repeatLines(count) {
  return `${Array.from({ length: count }, (_, i) => `export const line_${i} = ${i};`).join('\n')}\n`;
}

describe('long-file-ratchet rail', () => {
  test('lineLimitForPath enforces prod limit for src/scripts/examples and test limit for test/', () => {
    assert.equal(PROD_MAX_LINES, 475);
    assert.equal(TEST_MAX_LINES, 550);
    assert.equal(lineLimitForPath('src/browser.ts'), PROD_MAX_LINES);
    assert.equal(lineLimitForPath('scripts/lint-policy.mjs'), PROD_MAX_LINES);
    assert.equal(lineLimitForPath('examples/goal.mjs'), PROD_MAX_LINES);
    assert.equal(lineLimitForPath('examples/playwright.spec.ts'), PROD_MAX_LINES);
    assert.equal(lineLimitForPath('test/screen.test.mjs'), TEST_MAX_LINES);

    const custom = { prod: 300, test: 400 };
    assert.equal(lineLimitForPath('src/a.ts', custom), 300);
    assert.equal(lineLimitForPath('examples/demo.ts', custom), 300);
    assert.equal(lineLimitForPath('test/a.test.mjs', custom), 400);
  });

  test('loadLongFileBaseline handles missing, valid, and invalid baseline files', t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jev-ratchet-baseline-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));

    // Missing file fails closed
    const missingPath = path.join(dir, 'does-not-exist.json');
    assert.throws(() => loadLongFileBaseline(missingPath), /Missing long-file baseline/);

    // Valid tightened baseline
    const validPath = path.join(dir, 'valid.json');
    writeFileSync(
      validPath,
      JSON.stringify({ limits: { prod: 450, test: 500 }, longFile: { 'src/legacy.ts': 480 } }),
      'utf8',
    );
    assert.deepEqual(loadLongFileBaseline(validPath), {
      limits: { prod: 450, test: 500 },
      longFile: { 'src/legacy.ts': 480 },
    });

    // Inflated prod limit throws
    const badProdPath = path.join(dir, 'bad-prod.json');
    writeFileSync(
      badProdPath,
      JSON.stringify({ limits: { prod: PROD_MAX_LINES + 1, test: TEST_MAX_LINES }, longFile: {} }),
      'utf8',
    );
    assert.throws(() => loadLongFileBaseline(badProdPath), /limits\.prod/);

    // Inflated or non-integer test limit throws
    assert.throws(
      () => validateLongFileBaseline({ limits: { prod: PROD_MAX_LINES, test: TEST_MAX_LINES + 1 }, longFile: {} }),
      /limits\.test/,
    );
    assert.throws(() => validateLongFileBaseline({ limits: { prod: 0, test: 100 }, longFile: {} }), /limits\.prod/);
    assert.throws(() => validateLongFileBaseline({ limits: { prod: 100, test: 10.5 }, longFile: {} }), /limits\.test/);

    // Non-plain-object root, limits, or longFile throws
    for (const badRoot of [null, [], 'baseline', 42]) {
      assert.throws(() => validateLongFileBaseline(badRoot), /baseline root/);
    }
    for (const badLimits of [null, [], 'limits']) {
      assert.throws(() => validateLongFileBaseline({ limits: badLimits, longFile: {} }), /limits must be a plain object/);
    }
    const okLimits = { prod: PROD_MAX_LINES, test: TEST_MAX_LINES };
    for (const badLongFile of [null, undefined, [], 'none', 123]) {
      assert.throws(
        () => validateLongFileBaseline({ limits: okLimits, longFile: badLongFile }),
        /longFile must be a plain object/,
      );
    }

    // Empty keys and invalid longFile values throw
    assert.throws(() => validateLongFileBaseline({ limits: okLimits, longFile: { '': 480 } }), /non-empty/);
    assert.throws(() => validateLongFileBaseline({ limits: okLimits, longFile: { '   ': 480 } }), /non-empty/);
    for (const badCap of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '480',
      -1,
      0,
      480.5,
      null,
      [480],
      {},
    ]) {
      assert.throws(
        () => validateLongFileBaseline({ limits: okLimits, longFile: { 'src/legacy.ts': badCap } }),
        /longFile\["src\/legacy\.ts"\]/,
      );
    }
  });

  test('evaluateLongFileRatchet detects growth, shrink drift, under-limit removal, and missing files', () => {
    const baseline = {
      limits: { prod: 500, test: 550 },
      longFile: {
        'src/grown.ts': 520,
        'src/shrank.ts': 540,
        'src/under-limit.ts': 510,
        'src/deleted.ts': 530,
      },
    };
    const lineCounts = new Map([
      ['src/ok.ts', 500],
      ['test/ok.test.mjs', 550],
      ['examples/over.mjs', 501],
      ['test/over.test.mjs', 551],
      ['src/grown.ts', 525],
      ['src/shrank.ts', 515],
      ['src/under-limit.ts', 490],
    ]);

    const { growth, drift } = evaluateLongFileRatchet(lineCounts, baseline);

    assert.deepEqual(growth, [
      'examples/over.mjs: 501 lines exceeds limit 500',
      'src/grown.ts: 525 lines exceeds baseline cap 520 (limit 500)',
      'test/over.test.mjs: 551 lines exceeds limit 550',
    ]);
    assert.deepEqual(drift, [
      'src/shrank.ts: shrank to 515 lines below baseline 540; tighten lint-rules/long-file-baseline.json',
      'src/under-limit.ts: shrank to 490 lines below baseline 510; tighten lint-rules/long-file-baseline.json',
      'src/deleted.ts: listed in baseline (530) but file no longer exists',
      'src/under-limit.ts: 490 lines is now under limit 500; remove from baseline',
    ]);
  });

  test('checkRepoLongFileRatchet scans src/, test/, scripts/, and examples/ and flags oversized examples', t => {
    const dir = makeTempGitRepo(t);
    writeTracked(
      dir,
      'lint-rules/long-file-baseline.json',
      JSON.stringify({ limits: { prod: 475, test: 550 }, longFile: {} }),
    );
    writeTracked(dir, 'src/core.ts', repeatLines(100));
    writeTracked(dir, 'scripts/tool.mjs', repeatLines(120));
    writeTracked(dir, 'test/core.test.mjs', repeatLines(550));
    writeTracked(dir, 'examples/clean.mjs', repeatLines(475));
    writeTracked(dir, 'src/types.d.ts', repeatLines(600)); // .d.ts files are excluded

    const clean = checkRepoLongFileRatchet(dir);
    assert.equal(clean.fileCount, 4);
    assert.deepEqual(clean.growth, []);
    assert.deepEqual(clean.drift, []);

    // Growing an example file above 475 lines must fail the ratchet
    writeTracked(dir, 'examples/oversized.ts', repeatLines(476));
    const over = checkRepoLongFileRatchet(dir);
    assert.equal(over.fileCount, 5);
    assert.deepEqual(over.growth, ['examples/oversized.ts: 476 lines exceeds limit 475']);
    assert.deepEqual(over.drift, []);
  });

  test('checkRepoLongFileRatchet passes cleanly on the repository itself', () => {
    const result = checkRepoLongFileRatchet(REPO_ROOT);
    assert.ok(result.fileCount > 0, 'expected tracked code files to be scanned');
    assert.deepEqual(result.growth, []);
    assert.deepEqual(result.drift, []);
  });
});
