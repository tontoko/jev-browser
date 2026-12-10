#!/usr/bin/env node
/**
 * Deterministic architecture & contract guardrails (Polku-style static rail runner).
 * Enforces acyclic runtime dependencies, Workers/DOM isolation, layer boundaries,
 * secret encapsulation, and public package/command contract wiring with mutation self-checks.
 * Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildImportGraph,
  buildRepoImportGraph,
  findCycles,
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

await check('trace-isolation', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[section] ?? {};
    for (const name of Object.keys(deps)) {
      assert.equal(/(?:^|\/)statewalk$/.test(name), false, `package.json ${section} must not depend on ${name}`);
    }
  }

  const findStatewalkImports = importMap => {
    const hits = [];
    for (const [file, deps] of importMap.entries()) {
      for (const dep of deps) {
        if (/^statewalk(?:\/|$)|\/statewalk(?:\/|$)/.test(dep)) hits.push(`${file} -> ${dep}`);
      }
    }
    return hits;
  };
  assert.deepEqual(findStatewalkImports(graph.all), [], 'src/ must have zero imports from statewalk');

  const synthetic = buildImportGraph(
    ['src/trace.ts'],
    () => "import { explore } from 'statewalk'; export const x = explore;",
  );
  assert.equal(findStatewalkImports(synthetic.all).length, 1, 'mutation check: must catch statewalk imports');

  for (const isolated of ['src/index.ts', 'src/workers.ts', 'src/dom.ts']) {
    const closure = transitiveClosure(graph.all, isolated);
    const traceRefs = [...closure].filter(dep => dep === 'src/trace.ts' || dep.startsWith('src/trace/'));
    assert.deepEqual(traceRefs, [], `${isolated} must remain isolated from src/trace*`);
  }

  for (const file of srcFiles) {
    if (file !== 'src/trace.ts' && !file.startsWith('src/trace/')) continue;
    for (const dep of graph.all.get(file) ?? []) {
      assert.equal(/^(?:@playwright\/test|playwright\/test)(?:\/|$)/.test(dep), false, `${file} must never import ${dep}`);
    }
  }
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

if (failures.length > 0) {
  console.error('Architecture guardrail checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log(`check:arch passed (${srcFiles.length} src modules, ${commandCount} commands, cycles, boundaries & contracts verified).`);
