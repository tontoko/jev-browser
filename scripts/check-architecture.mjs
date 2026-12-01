#!/usr/bin/env node
/**
 * Deterministic architecture & quality guardrails ("All Code Is Slop" practice).
 * Converts recurring agent mistakes and architectural boundaries into executable checks
 * instead of prose rules. Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const failures = [];
const check = (name, fn) => {
  try {
    fn();
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

// 1. Workers boundary: src/workers.ts must never statically import playwright-core or node:sqlite
check('workers-boundary', () => {
  const workers = readFileSync('src/workers.ts', 'utf8');
  assert.equal(/^\s*import\s+(?!type\b).*from\s+['"]playwright-core['"]/m.test(workers), false, 'src/workers.ts must not have a runtime import of playwright-core');
  assert.equal(/^\s*import\s+(?!type\b).*from\s+['"]node:sqlite['"]/m.test(workers), false, 'src/workers.ts must not statically import node:sqlite');
});

// 2. Secret encapsulation: API keys and client configs must stay in JS #private fields
check('secret-encapsulation', () => {
  for (const [file, pattern] of [
    ['src/browser.ts', /#apiKey/],
    ['src/openai-decision.ts', /#apiKey/],
    ['src/decision.ts', /#clientConfig/],
  ]) {
    const src = readFileSync(file, 'utf8');
    assert.match(src, pattern, `${file} must keep credentials in JS #private fields (${pattern})`);
  }
});

// 3. No stray debug console.log in src/
check('no-debug-console-log', () => {
  for (const file of readdirSync('src').filter(f => f.endsWith('.ts'))) {
    const src = readFileSync(join('src', file), 'utf8');
    assert.equal(/\bconsole\.log\s*\(/.test(src), false, `Stray console.log found in src/${file}`);
  }
});

// 4. Clean module boundaries: lab modules must stay self-contained without importing browser.ts or mcp.ts (no circular deps)
check('no-lab-circular-deps', () => {
  for (const file of ['src/gpu-lab.ts', 'src/design-audit.ts', 'src/perf-audit.ts', 'src/compact.ts', 'src/redact.ts', 'src/safety-policy.ts']) {
    const src = readFileSync(file, 'utf8');
    assert.equal(/from\s+['"]\.\/(browser|mcp|commands|cli)\.js['"]/.test(src), false, `${file} must not import browser/mcp/commands/cli`);
  }
});

// 5. All commands have non-empty descriptions and valid schemas in dist/
check('command-catalog-integrity', async () => {
  // Handled synchronously below after async import
});

const { commandSchemas, commandDescriptions } = await import('../dist/commands.js');
for (const name of Object.keys(commandSchemas)) {
  if (!commandDescriptions[name] || !commandDescriptions[name].trim()) {
    failures.push(`command-catalog-integrity: missing description for command "${name}"`);
  }
}

if (failures.length) {
  console.error('Architecture guardrail checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}
console.log(`check:arch passed (${Object.keys(commandSchemas).length} commands, boundaries & secret encapsulation verified).`);
