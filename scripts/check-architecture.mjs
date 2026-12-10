#!/usr/bin/env node
/**
 * Deterministic architecture & contract guardrails (Polku-style static rail runner).
 * Enforces acyclic runtime dependencies, Workers/DOM isolation, layer boundaries,
 * secret encapsulation, and public package/command contract wiring with mutation self-checks.
 * Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildImportGraph,
  buildRepoImportGraph,
  findCycles,
  parseModuleImports,
  trackedFiles,
  transitiveClosure,
} from './rails/source-scanner.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const PURE_LEAF_AND_LAB_MODULES = [
  'src/types.ts',
  'src/errors.ts',
  'src/safety-policy.ts',
  'src/redact.ts',
  'src/compact.ts',
  'src/cache-key.ts',
  'src/gpu-lab.ts',
  'src/design-audit.ts',
  'src/perf-audit.ts',
];

const ORCHESTRATION_LAYERS = new Set([
  'src/browser.ts',
  'src/mcp.ts',
  'src/commands.ts',
  'src/cli.ts',
  'src/mcp-stdio.ts',
  'src/runner.ts',
]);

const failures = [];
const check = async (name, fn) => {
  try {
    await fn();
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const srcFiles = trackedFiles(REPO_ROOT, rel => /^src\/.*\.ts$/.test(rel) && !rel.endsWith('.d.ts'));
const graph = buildRepoImportGraph(REPO_ROOT, srcFiles);

await check('no-runtime-cycles', () => {
  assert.ok(srcFiles.length >= 50, `expected >= 50 src files, got ${srcFiles.length}`);
  assert.deepEqual(findCycles(graph.runtime), []);

  const synthetic = buildImportGraph(
    ['src/a.ts', 'src/b.ts', 'src/c.ts'],
    file => {
      if (file === 'src/a.ts') return "import { b } from './b.js'; export const a = b;";
      if (file === 'src/b.ts') return "import { c } from './c.js'; export const b = c;";
      return "import { a } from './a.js'; export const c = a;";
    },
  );
  assert.equal(findCycles(synthetic.runtime).length, 1, 'mutation check: cycle detector must catch synthetic cycles');
});

await check('workers-boundary', () => {
  const directStatic = graph.staticRuntime.get('src/workers.ts') ?? [];
  assert.equal(directStatic.includes('playwright-core'), false, 'src/workers.ts must not statically import playwright-core');
  assert.equal(directStatic.includes('node:sqlite'), false, 'src/workers.ts must not statically import node:sqlite');
  assert.equal(directStatic.includes('node:child_process'), false, 'src/workers.ts must not statically import node:child_process');

  const closure = transitiveClosure(graph.runtime, 'src/workers.ts');
  for (const forbidden of ['node:sqlite', 'node:child_process', 'src/cli.ts', 'src/mcp-stdio.ts']) {
    assert.equal(closure.has(forbidden), false, `src/workers.ts must never transitively reach ${forbidden}`);
  }

  const synthetic = buildImportGraph(
    ['src/workers.ts', 'src/helper.ts'],
    file =>
      file === 'src/workers.ts'
        ? "import { h } from './helper.js'; export const w = h;"
        : "import { DatabaseSync } from 'node:sqlite'; export const h = DatabaseSync;",
  );
  assert.equal(transitiveClosure(synthetic.runtime, 'src/workers.ts').has('node:sqlite'), true, 'mutation check: must catch transitive node:sqlite');
});

await check('dom-bundle-purity', () => {
  const closure = transitiveClosure(graph.runtime, 'src/dom.ts');
  assert.deepEqual([...closure].filter(dep => dep.startsWith('node:')), [], 'src/dom.ts must never reach node:*');
  for (const forbidden of ORCHESTRATION_LAYERS) {
    assert.equal(closure.has(forbidden), false, `src/dom.ts must never reach ${forbidden}`);
  }
});

await check('layer-boundaries', () => {
  const violations = [];
  for (const mod of PURE_LEAF_AND_LAB_MODULES) {
    for (const dep of graph.runtime.get(mod) ?? []) {
      if (ORCHESTRATION_LAYERS.has(dep)) violations.push(`${mod} -> ${dep}`);
    }
  }
  assert.deepEqual(violations, []);
});

await check('secret-encapsulation', () => {
  for (const [file, pattern] of [
    ['src/browser.ts', /#apiKey\b/],
    ['src/openai-decision.ts', /#apiKey\b/],
    ['src/decision.ts', /#clientConfig\b/],
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.match(src, pattern, `${file} must keep credentials in JS #private fields`);
  }
});

let commandCount = 0;
await check('contract-wiring', async () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    const importPath = typeof target === 'string' ? target : target.import;
    const typesPath = typeof target === 'string' ? undefined : target.types;
    assert.ok(existsSync(path.join(REPO_ROOT, importPath)), `missing dist export for ${subpath}: ${importPath}`);
    if (typesPath) {
      assert.ok(existsSync(path.join(REPO_ROOT, typesPath)), `missing dist types for ${subpath}: ${typesPath}`);
    }
  }
  for (const [binName, binPath] of Object.entries(pkg.bin)) {
    assert.ok(existsSync(path.join(REPO_ROOT, binPath)), `missing bin target for ${binName}: ${binPath}`);
  }

  const { commandSchemas, commandDescriptions } = await import('../dist/commands.js');
  const schemaNames = Object.keys(commandSchemas).sort();
  const descNames = Object.keys(commandDescriptions).sort();
  commandCount = schemaNames.length;
  assert.deepEqual(descNames, schemaNames, 'commandDescriptions keys must exactly match commandSchemas keys');
  for (const name of schemaNames) {
    assert.ok(typeof commandDescriptions[name] === 'string' && commandDescriptions[name].trim().length > 0, `empty description for ${name}`);
    assert.equal(typeof commandSchemas[name].safeParse, 'function', `invalid zod schema for ${name}`);
  }
});

function collectDtsEntries(dir, relBase = 'dist') {
  const entries = [];
  if (!existsSync(dir)) return entries;
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, dirent.name);
    const rel = `${relBase}/${dirent.name}`;
    if (dirent.isDirectory()) {
      entries.push(...collectDtsEntries(full, rel));
    } else if (/\.d\.[cm]?ts$/.test(dirent.name)) {
      entries.push({ file: rel, content: readFileSync(full, 'utf8') });
    }
  }
  return entries.sort((a, b) => a.file.localeCompare(b.file));
}

function packageNameFromSpecifier(spec) {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('dist/')) return null;
  if (spec.startsWith('node:')) return 'node:';
  if (spec.startsWith('@')) return spec.split('/').slice(0, 2).join('/');
  return spec.split('/')[0];
}

function allowedPublicDtsPackages(pkg) {
  const allowed = new Set(Object.keys(pkg.dependencies ?? {}));
  for (const name of Object.keys(pkg.peerDependencies ?? {})) {
    if (pkg.peerDependenciesMeta?.[name]?.optional !== true) allowed.add(name);
  }
  return allowed;
}

function findDisallowedDtsImports(dtsEntries, pkg) {
  const allowed = allowedPublicDtsPackages(pkg);
  const violations = [];
  for (const { file, content } of dtsEntries) {
    const specs = new Set(parseModuleImports(file, content).all);
    for (const match of content.matchAll(/^\s*\/\/\/\s*<reference\s+types=["']([^"']+)["']\s*\/>/gm)) {
      const ref = match[1];
      if (ref !== 'node') specs.add(ref);
    }
    for (const spec of specs) {
      const pkgName = packageNameFromSpecifier(spec);
      if (pkgName === null || pkgName === 'node:') continue;
      if (!allowed.has(pkgName)) violations.push(`${file} -> ${spec} (${pkgName})`);
    }
  }
  return violations.sort();
}

let dtsCount = 0;
await check('public-dts-boundary', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const dtsEntries = collectDtsEntries(path.join(REPO_ROOT, 'dist'));
  dtsCount = dtsEntries.length;
  assert.ok(dtsEntries.length > 0, 'expected emitted dist/**/*.d.ts files (run npm run build first)');
  assert.deepEqual(
    findDisallowedDtsImports(dtsEntries, pkg),
    [],
    'emitted dist/**/*.d.ts must only import dependencies, non-optional peerDependencies, or node:*',
  );

  assert.equal(
    findDisallowedDtsImports([{ file: 'dist/decision.d.ts', content: "import type { EntryType } from '@typesafe-ai/sdk';" }], pkg).length,
    1,
    'mutation check: must reject optionalDependency import from @typesafe-ai/sdk',
  );
  assert.equal(
    findDisallowedDtsImports([{ file: 'dist/workers.d.ts', content: "import type { Browser } from '@cloudflare/playwright';" }], pkg).length,
    1,
    'mutation check: must reject optional peerDependency import from @cloudflare/playwright',
  );
  assert.equal(
    findDisallowedDtsImports([{ file: 'dist/inline.d.ts', content: "export type Leak = import('@typesafe-ai/sdk').Usage;" }], pkg).length,
    1,
    'mutation check: must reject inline import() type from @typesafe-ai/sdk',
  );
  assert.equal(
    findDisallowedDtsImports([{ file: 'dist/dev.d.ts', content: "import type { TestType } from '@playwright/test';" }], pkg).length,
    1,
    'mutation check: must reject devDependency import from @playwright/test',
  );
  assert.deepEqual(
    findDisallowedDtsImports(
      [{
        file: 'dist/ok.d.ts',
        content: [
          "import type { Page } from 'playwright-core';",
          "import { z } from 'zod';",
          "import type { McpServer } from '@modelcontextprotocol/server';",
          "import type { Readable } from 'node:stream';",
          "import type { DecisionRequest } from './decision.js';",
        ].join('\n'),
      }],
      pkg,
    ),
    [],
    'mutation check: allowed dependencies, non-optional peers, node:*, and relative imports must pass',
  );
});

if (failures.length > 0) {
  console.error('Architecture guardrail checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log(`check:arch passed (${srcFiles.length} src modules, ${dtsCount} d.ts files, ${commandCount} commands, cycles, boundaries & contracts verified).`);
