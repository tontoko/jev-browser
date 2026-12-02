#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { checkRepoLongFileRatchet } from './rails/long-file-ratchet.mjs';
import { findLintSuppressions, trackedFiles } from './rails/source-scanner.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const failures = [];

const files = trackedFiles(
  REPO_ROOT,
  rel => /^(?:src|scripts)\/.*\.[cm]?[jt]s$/.test(rel) && !rel.endsWith('.d.ts'),
);

for (const file of files) {
  const hits = findLintSuppressions(file, readFileSync(path.join(REPO_ROOT, file), 'utf8'));
  for (const hit of hits) {
    failures.push(`lint-suppression: ${hit.file}:${hit.line}: ${hit.text}`);
  }
}

const ratchet = checkRepoLongFileRatchet(REPO_ROOT);
for (const msg of ratchet.growth) failures.push(`long-file-growth: ${msg}`);
for (const msg of ratchet.drift) failures.push(`long-file-drift: ${msg}`);

if (failures.length > 0) {
  console.error('Lint policy checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log(`lint:policy passed (${files.length} src/scripts checked for zero suppressions, ${ratchet.fileCount} files checked by long-file ratchet).`);
