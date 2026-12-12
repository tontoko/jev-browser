import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { trackedFiles } from './source-scanner.mjs';

export const PROD_MAX_LINES = 475;
export const TEST_MAX_LINES = 550;

const CODE_FILE_RE = /^(?:src|test|scripts|examples)\/.*\.[cm]?[jt]s$/;
const TEST_FILE_RE = /^test\//;

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function lineLimitForPath(rel, limits = { prod: PROD_MAX_LINES, test: TEST_MAX_LINES }) {
  return TEST_FILE_RE.test(rel) ? limits.test : limits.prod;
}

export function validateLongFileBaseline(parsed) {
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid long-file baseline: baseline root must be a plain object.');
  }
  if (parsed.limits !== undefined && !isPlainObject(parsed.limits)) {
    throw new Error('Invalid long-file baseline: limits must be a plain object.');
  }
  const prod = parsed.limits?.prod ?? PROD_MAX_LINES;
  const test = parsed.limits?.test ?? TEST_MAX_LINES;
  if (typeof prod !== 'number' || !Number.isSafeInteger(prod) || prod < 1 || prod > PROD_MAX_LINES) {
    throw new Error(
      `Invalid long-file baseline: limits.prod (${String(prod)}) must be an integer between 1 and ${PROD_MAX_LINES}.`,
    );
  }
  if (typeof test !== 'number' || !Number.isSafeInteger(test) || test < 1 || test > TEST_MAX_LINES) {
    throw new Error(
      `Invalid long-file baseline: limits.test (${String(test)}) must be an integer between 1 and ${TEST_MAX_LINES}.`,
    );
  }
  if (!isPlainObject(parsed.longFile)) {
    throw new Error('Invalid long-file baseline: longFile must be a plain object.');
  }
  for (const [file, cap] of Object.entries(parsed.longFile)) {
    if (file.trim().length === 0) {
      throw new Error('Invalid long-file baseline: longFile keys must be non-empty file paths.');
    }
    if (typeof cap !== 'number' || !Number.isFinite(cap) || !Number.isSafeInteger(cap) || cap < 1) {
      throw new Error(
        `Invalid long-file baseline: longFile["${file}"] (${String(cap)}) must be a finite positive safe integer.`,
      );
    }
  }
  return {
    limits: { prod, test },
    longFile: parsed.longFile,
  };
}

export function loadLongFileBaseline(baselinePath) {
  if (!existsSync(baselinePath)) {
    throw new Error(`Missing long-file baseline: ${baselinePath}`);
  }
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  return validateLongFileBaseline(parsed);
}

export function evaluateLongFileRatchet(lineCounts, baseline) {
  const limits = baseline.limits ?? { prod: PROD_MAX_LINES, test: TEST_MAX_LINES };
  const longFile = baseline.longFile ?? {};
  const growth = [];
  const drift = [];

  for (const [file, lines] of [...lineCounts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const limit = lineLimitForPath(file, limits);
    const recorded = longFile[file];
    if (typeof recorded === 'number') {
      if (lines > recorded) {
        growth.push(`${file}: ${lines} lines exceeds baseline cap ${recorded} (limit ${limit})`);
      } else if (lines < recorded) {
        drift.push(`${file}: shrank to ${lines} lines below baseline ${recorded}; tighten lint-rules/long-file-baseline.json`);
      }
    } else if (lines > limit) {
      growth.push(`${file}: ${lines} lines exceeds limit ${limit}`);
    }
  }

  for (const [file, recorded] of Object.entries(longFile).sort(([a], [b]) => a.localeCompare(b))) {
    if (!lineCounts.has(file)) {
      drift.push(`${file}: listed in baseline (${recorded}) but file no longer exists`);
    } else if (lineCounts.get(file) <= lineLimitForPath(file, limits)) {
      drift.push(`${file}: ${lineCounts.get(file)} lines is now under limit ${lineLimitForPath(file, limits)}; remove from baseline`);
    }
  }

  return { growth, drift };
}

export function checkRepoLongFileRatchet(repoRoot) {
  const baselinePath = path.join(repoRoot, 'lint-rules', 'long-file-baseline.json');
  const baseline = loadLongFileBaseline(baselinePath);
  const files = trackedFiles(repoRoot, rel => CODE_FILE_RE.test(rel) && !rel.endsWith('.d.ts'));
  const lineCounts = new Map();
  for (const file of files) {
    const full = path.join(repoRoot, file);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, 'utf8');
    const lines = text.length === 0 ? 0 : text.replace(/\n$/, '').split('\n').length;
    lineCounts.set(file, lines);
  }
  return {
    fileCount: lineCounts.size,
    ...evaluateLongFileRatchet(lineCounts, baseline),
  };
}
