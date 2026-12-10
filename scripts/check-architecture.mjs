#!/usr/bin/env node
/**
 * Deterministic architecture & contract guardrails (static rail runner).
 * Enforces acyclic runtime dependencies, Workers/DOM isolation, layer boundaries,
 * secret encapsulation, and public package/command contract wiring with mutation self-checks.
 * Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  buildImportGraph,
  buildRepoImportGraph,
  findCycles,
  findLintSuppressions,
  hasPrivateClassField,
  parseModuleImports,
  trackedFiles,
  transitiveClosure,
} from './rails/source-scanner.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const PURE_LEAF_AND_LAB_MODULES = [
  'src/types.ts',
  'src/errors.ts',
  'src/safety-policy.ts',
  'src/safety-policy-core.ts',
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

const WORKERS_FORBIDDEN_MODULES = [
  'playwright-core',
  'src/sqlite-store.ts',
  'node:sqlite',
  'sqlite',
  'node:child_process',
  'child_process',
  'node:module',
  'module',
  'node:fs',
  'fs',
  'node:fs/promises',
  'fs/promises',
  'src/cli.ts',
  'src/mcp-stdio.ts',
];

const NODE_BUILTIN_SET = new Set(
  builtinModules.flatMap(name => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])),
);

const FALLBACK_DESCRIPTION_RE = /^Execute native Playwright .+ on the selected browser session\. No model call\.$/;

function isNodeBuiltin(spec) {
  return spec.startsWith('node:') || NODE_BUILTIN_SET.has(spec);
}

function unresolvedInClosure(importGraph, closure, allowlist = new Set()) {
  const hits = [];
  for (const mod of closure) {
    if (allowlist.has(mod)) continue;
    for (const entry of importGraph.unresolvedDynamic.get(mod) ?? []) {
      hits.push(`${entry.file}:${entry.line} ${entry.kind}(${entry.expression})`);
    }
  }
  return hits;
}

function checkWorkersBoundary(importGraph, allowlist = new Set()) {
  const closure = transitiveClosure(importGraph.runtime, 'src/workers.ts');
  const violations = [];
  for (const forbidden of WORKERS_FORBIDDEN_MODULES) {
    if (closure.has(forbidden)) {
      violations.push(`src/workers.ts transitively reaches forbidden module ${forbidden}`);
    }
  }
  for (const dep of closure) {
    if (dep.startsWith('playwright-core/')) {
      violations.push(`src/workers.ts transitively reaches forbidden subpath ${dep}`);
    }
  }
  for (const unresolved of unresolvedInClosure(importGraph, closure, allowlist)) {
    violations.push(`src/workers.ts transitively reaches unresolved dynamic import: ${unresolved}`);
  }
  return violations;
}

function checkDomBundlePurity(importGraph, allowlist = new Set()) {
  const closure = transitiveClosure(importGraph.runtime, 'src/dom.ts');
  const violations = [];
  for (const dep of closure) {
    if (isNodeBuiltin(dep)) violations.push(`src/dom.ts transitively reaches Node builtin ${dep}`);
    if (ORCHESTRATION_LAYERS.has(dep)) violations.push(`src/dom.ts transitively reaches ${dep}`);
  }
  for (const unresolved of unresolvedInClosure(importGraph, closure, allowlist)) {
    violations.push(`src/dom.ts transitively reaches unresolved dynamic import: ${unresolved}`);
  }
  return violations;
}

function checkLayerBoundaries(importGraph, leafModules = PURE_LEAF_AND_LAB_MODULES) {
  const violations = [];
  for (const mod of leafModules) {
    const closure = transitiveClosure(importGraph.runtime, mod);
    closure.delete(mod);
    for (const dep of closure) {
      if (ORCHESTRATION_LAYERS.has(dep)) violations.push(`${mod} ->* ${dep}`);
    }
  }
  return violations;
}

function checkSecretEncapsulation(entries) {
  const violations = [];
  for (const [file, source, fieldName] of entries) {
    if (!hasPrivateClassField(file, source, fieldName)) {
      violations.push(`${file} must keep credentials in JS #${fieldName} private class field`);
    }
  }
  return violations;
}

function checkCommandContracts(schemas, descriptions) {
  const violations = [];
  const schemaNames = Object.keys(schemas).sort();
  const descNames = Object.keys(descriptions).sort();
  if (JSON.stringify(descNames) !== JSON.stringify(schemaNames)) {
    const missing = schemaNames.filter(n => !Object.hasOwn(descriptions, n));
    const extra = descNames.filter(n => !Object.hasOwn(schemas, n));
    violations.push(`commandDescriptions mismatch (missing: [${missing.join(', ')}], extra: [${extra.join(', ')}])`);
  }
  for (const name of schemaNames) {
    const desc = descriptions[name];
    if (typeof desc !== 'string' || desc.trim().length === 0) {
      violations.push(`empty description for ${name}`);
    } else if (FALLBACK_DESCRIPTION_RE.test(desc)) {
      violations.push(`fallback description detected for ${name}`);
    }
    if (typeof schemas[name]?.safeParse !== 'function') {
      violations.push(`invalid zod schema for ${name}`);
    }
  }
  return violations;
}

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

await check('scanner-negative-fixtures', () => {
  const afterStringBlockComment = parseModuleImports(
    'src/fixture.ts',
    `const s = "/*";\nimport fs from 'node:fs';\nexport const x = fs;`,
  );
  assert.ok(afterStringBlockComment.staticRuntime.includes('node:fs'), 'must detect import after string containing /*');

  const nonBolImport = parseModuleImports(
    'src/fixture.ts',
    `const a = 1; import cp from 'node:child_process'; export const y = cp;`,
  );
  assert.ok(nonBolImport.staticRuntime.includes('node:child_process'), 'must detect non-BOL import');

  const templateDynamic = parseModuleImports(
    'src/fixture.ts',
    'export async function load() { return import(`node:fs/promises`); }',
  );
  assert.ok(templateDynamic.dynamicRuntime.includes('node:fs/promises'), 'must detect template literal dynamic import');

  const createRequireDirect = parseModuleImports(
    'src/fixture.ts',
    `import { createRequire } from 'node:module'; const pw = createRequire(import.meta.url)('playwright-core/package.json');`,
  );
  assert.ok(createRequireDirect.staticRuntime.includes('node:module'), 'must detect node:module import');
  assert.ok(
    createRequireDirect.dynamicRuntime.includes('playwright-core/package.json'),
    'must detect chained createRequire(...) call',
  );

  const createRequireAlias = parseModuleImports(
    'src/fixture.ts',
    `import { createRequire } from 'node:module'; const req = createRequire(import.meta.url); req('playwright-core');`,
  );
  assert.ok(createRequireAlias.dynamicRuntime.includes('playwright-core'), 'must detect aliased createRequire call');

  const builtinModuleCall = parseModuleImports(
    'src/fixture.ts',
    `const fs = process.getBuiltinModule('fs'); const sqlite = globalThis.process.getBuiltinModule('node:sqlite');`,
  );
  assert.ok(builtinModuleCall.dynamicRuntime.includes('fs'), 'must detect process.getBuiltinModule(bare)');
  assert.ok(builtinModuleCall.dynamicRuntime.includes('node:sqlite'), 'must detect process.getBuiltinModule(node:*)');

  const unresolvedVar = parseModuleImports(
    'src/fixture.ts',
    `export async function load(mod: string) { return import(mod); }`,
  );
  assert.equal(unresolvedVar.unresolvedDynamic.length, 1, 'must track unresolved variable import(mod)');

  const typeOnly = parseModuleImports(
    'src/fixture.ts',
    `import type { Page } from 'playwright-core'; import { type Stats } from 'node:fs'; export type P = Page;`,
  );
  assert.deepEqual(typeOnly.runtime, [], 'type-only imports must not be treated as runtime imports');

  const templateSuppression = findLintSuppressions('src/fixture.ts', 'const s = `${/* @ts-ignore */ 1}`;');
  assert.equal(templateSuppression.length, 1, 'must detect suppression inside template expression');

  const regexSuppression = findLintSuppressions('src/fixture.ts', "function f() { return /'/; // biome-ignore lint: x\n}");
  assert.equal(regexSuppression.length, 1, 'must detect suppression after keyword-preceded regex literal');
});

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
  assert.deepEqual(checkWorkersBoundary(graph), []);

  const syntheticCases = [
    ['transitive node:sqlite', "import { DatabaseSync } from 'node:sqlite'; export const h = DatabaseSync;"],
    ['transitive playwright-core', 'export const h = () => import(`playwright-core`);'],
    ['transitive node:fs', "const s = '/*'; import { readFileSync } from 'node:fs'; export const h = readFileSync;"],
    ['transitive getBuiltinModule', "export const h = process.getBuiltinModule('fs');"],
    ['transitive createRequire', "import { createRequire } from 'node:module'; export const h = createRequire(import.meta.url)('playwright-core');"],
    ['unresolved dynamic import', 'export const h = (m: string) => import(m);'],
  ];
  for (const [label, helperSource] of syntheticCases) {
    const synthetic = buildImportGraph(['src/workers.ts', 'src/helper.ts'], file =>
      file === 'src/workers.ts' ? "import { h } from './helper.js'; export const w = h;" : helperSource,
    );
    assert.ok(
      checkWorkersBoundary(synthetic).length > 0,
      `mutation check (${label}): workers-boundary must reject synthetic violation`,
    );
  }
});

await check('dom-bundle-purity', () => {
  assert.deepEqual(checkDomBundlePurity(graph), []);

  const bareBuiltin = buildImportGraph(['src/dom.ts', 'src/dom-helper.ts'], file =>
    file === 'src/dom.ts'
      ? "import { h } from './dom-helper.js'; export const d = h;"
      : "import fs from 'fs'; export const h = fs;",
  );
  assert.ok(
    checkDomBundlePurity(bareBuiltin).length > 0,
    'mutation check: dom-bundle-purity must catch bare Node builtins like fs',
  );

  const orchestrationLeak = buildImportGraph(['src/dom.ts', 'src/dom-helper.ts', 'src/browser.ts'], file => {
    if (file === 'src/dom.ts') return "import { h } from './dom-helper.js'; export const d = h;";
    if (file === 'src/dom-helper.ts') return "import { b } from './browser.js'; export const h = b;";
    return 'export const b = 1;';
  });
  assert.ok(
    checkDomBundlePurity(orchestrationLeak).length > 0,
    'mutation check: dom-bundle-purity must catch transitive orchestration imports',
  );
});

await check('layer-boundaries', () => {
  assert.deepEqual(checkLayerBoundaries(graph), []);

  const transitiveLeak = buildImportGraph(['src/compact.ts', 'src/mid.ts', 'src/browser.ts'], file => {
    if (file === 'src/compact.ts') return "import { m } from './mid.js'; export const c = m;";
    if (file === 'src/mid.ts') return "import { b } from './browser.js'; export const m = b;";
    return 'export const b = 1;';
  });
  assert.ok(
    checkLayerBoundaries(transitiveLeak, ['src/compact.ts']).length > 0,
    'mutation check: layer-boundaries must catch transitive leaks into orchestration layers',
  );
});

await check('secret-encapsulation', () => {
  const realEntries = [
    ['src/browser.ts', readFileSync(path.join(REPO_ROOT, 'src/browser.ts'), 'utf8'), 'apiKey'],
    ['src/openai-decision.ts', readFileSync(path.join(REPO_ROOT, 'src/openai-decision.ts'), 'utf8'), 'apiKey'],
    ['src/decision.ts', readFileSync(path.join(REPO_ROOT, 'src/decision.ts'), 'utf8'), 'clientConfig'],
  ];
  assert.deepEqual(checkSecretEncapsulation(realEntries), []);

  const missingPrivate = checkSecretEncapsulation([
    ['src/browser.ts', 'export class JevBrowser { /* #apiKey */ apiKey?: string; }', 'apiKey'],
  ]);
  assert.equal(
    missingPrivate.length,
    1,
    'mutation check: secret-encapsulation must fail when #private class field is missing or only in a comment',
  );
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
  commandCount = Object.keys(commandSchemas).length;
  assert.deepEqual(checkCommandContracts(commandSchemas, commandDescriptions), []);

  const dummySchema = { safeParse: () => ({ success: true }) };
  assert.ok(
    checkCommandContracts({ a: dummySchema, b: dummySchema }, { a: 'Real description.' }).length > 0,
    'mutation check: contract-wiring must fail when a command description is missing',
  );
  assert.ok(
    checkCommandContracts(
      { hover: dummySchema },
      { hover: 'Execute native Playwright hover on the selected browser session. No model call.' },
    ).length > 0,
    'mutation check: contract-wiring must fail on fallback descriptions',
  );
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

console.log(
  `check:arch passed (${srcFiles.length} src modules, ${dtsCount} d.ts files, ${commandCount} commands, AST scanner, cycles, boundaries, secrets & contracts verified with mutation self-checks).`,
);
