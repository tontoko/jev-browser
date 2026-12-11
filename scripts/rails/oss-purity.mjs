import { readFileSync } from 'node:fs';
import path from 'node:path';
import { trackedFiles } from './source-scanner.mjs';

// Built dynamically so this guardrail file never contains the literal forbidden brand token.
export const FORBIDDEN_BRAND_TOKEN = ['pol', 'ku'].join('');
const FORBIDDEN_BRAND_RE = new RegExp(FORBIDDEN_BRAND_TOKEN, 'i');
const CANONICAL_REPO_URL_RE = new RegExp(`github\\.com/${FORBIDDEN_BRAND_TOKEN}-learning/jev-browser`, 'gi');
const REPO_URL_ALLOWED_FILES = new Set(['package.json', 'README.md', 'README.ja.md']);

function isBinaryBuffer(buffer) {
  return buffer.includes(0);
}

function sanitizeAllowedRepoUrls(file, text) {
  if (!REPO_URL_ALLOWED_FILES.has(file) && !/^docs\/releases\/[^/]+\.md$/.test(file)) return text;
  return text.replace(CANONICAL_REPO_URL_RE, '');
}

/**
 * Checks a list of `{ file, content }` entries (where `content` is a UTF-8 string or raw Buffer)
 * for forbidden private branding in filenames or text lines.
 */
export function checkOssPurityEntries(entries) {
  const violations = [];
  for (const { file, content } of entries) {
    if (FORBIDDEN_BRAND_RE.test(file)) {
      violations.push(`forbidden private branding in filename: ${file}`);
    }
    if (content === undefined) continue;
    if (Buffer.isBuffer(content) && isBinaryBuffer(content)) continue;
    const rawText = Buffer.isBuffer(content) ? content.toString('utf8') : content;
    const text = sanitizeAllowedRepoUrls(file, rawText);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (FORBIDDEN_BRAND_RE.test(lines[i])) {
        violations.push(`forbidden private branding in ${file}:${i + 1}`);
      }
    }
  }
  return violations;
}

/** Scans all git-tracked filenames and UTF-8 text files under `repoRoot` for private branding leaks. */
export function checkRepoOssPurity(repoRoot) {
  const files = trackedFiles(repoRoot);
  const entries = files.map(file => ({
    file,
    content: readFileSync(path.join(repoRoot, file)),
  }));
  return { fileCount: files.length, violations: checkOssPurityEntries(entries) };
}
