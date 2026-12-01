import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import {
  buildImportGraph,
  buildRepoImportGraph,
  findCycles,
  trackedFiles,
  transitiveClosure,
} from '../scripts/rails/source-scanner.mjs';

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

describe('Polku-style architecture & contract wiring rails', () => {
  const srcFiles = trackedFiles(REPO_ROOT, rel => /^src\/.*\.ts$/.test(rel) && !rel.endsWith('.d.ts'));
  const graph = buildRepoImportGraph(REPO_ROOT, srcFiles);

  test('zero runtime circular dependencies across src/', () => {
    assert.ok(srcFiles.length >= 50);
    const cycles = findCycles(graph.runtime);
    assert.deepEqual(cycles, []);
  });

  test('mutation check: cycle detector catches a planted runtime cycle', () => {
    const synthetic = buildImportGraph(
      ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      file => {
        if (file === 'src/a.ts') return "import { b } from './b.js'; export const a = b;";
        if (file === 'src/b.ts') return "import { c } from './c.js'; export const b = c;";
        return "import { a } from './a.js'; export const c = a;";
      },
    );
    const cycles = findCycles(synthetic.runtime);
    assert.equal(cycles.length, 1);
    assert.deepEqual(cycles[0], ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/a.ts']);
  });

  test('workers boundary: src/workers.ts never statically imports playwright-core or reaches sqlite/cli/mcp-stdio', () => {
    const directStatic = graph.staticRuntime.get('src/workers.ts') ?? [];
    assert.equal(directStatic.includes('playwright-core'), false);
    assert.equal(directStatic.includes('node:sqlite'), false);
    assert.equal(directStatic.includes('node:child_process'), false);

    const closure = transitiveClosure(graph.runtime, 'src/workers.ts');
    for (const forbidden of ['node:sqlite', 'node:child_process', 'src/cli.ts', 'src/mcp-stdio.ts']) {
      assert.equal(closure.has(forbidden), false, `src/workers.ts must never transitively reach ${forbidden}`);
    }
  });

  test('mutation check: workers boundary detector catches transitive node:sqlite leakage', () => {
    const synthetic = buildImportGraph(
      ['src/workers.ts', 'src/helper.ts'],
      file =>
        file === 'src/workers.ts'
          ? "import { h } from './helper.js'; export const w = h;"
          : "import { DatabaseSync } from 'node:sqlite'; export const h = DatabaseSync;",
    );
    const closure = transitiveClosure(synthetic.runtime, 'src/workers.ts');
    assert.equal(closure.has('node:sqlite'), true);
  });

  test('browser bundle purity: src/dom.ts transitive runtime closure imports zero node:* modules', () => {
    const closure = transitiveClosure(graph.runtime, 'src/dom.ts');
    const nodeBuiltins = [...closure].filter(dep => dep.startsWith('node:'));
    assert.deepEqual(nodeBuiltins, []);
    for (const forbidden of ORCHESTRATION_LAYERS) {
      assert.equal(closure.has(forbidden), false, `src/dom.ts must never reach ${forbidden}`);
    }
  });

  test('layer boundary: pure leaf, security, and lab modules never import orchestration/transport layers', () => {
    const violations = [];
    for (const mod of PURE_LEAF_AND_LAB_MODULES) {
      for (const dep of graph.runtime.get(mod) ?? []) {
        if (ORCHESTRATION_LAYERS.has(dep)) {
          violations.push(`${mod} -> ${dep}`);
        }
      }
    }
    assert.deepEqual(violations, []);
  });

  test('secret encapsulation: credentials stay in JS #private fields', () => {
    for (const [file, pattern] of [
      ['src/browser.ts', /#apiKey\b/],
      ['src/openai-decision.ts', /#apiKey\b/],
      ['src/decision.ts', /#clientConfig\b/],
    ]) {
      const src = readFileSync(path.join(REPO_ROOT, file), 'utf8');
      assert.match(src, pattern, `${file} must keep credentials in JS #private fields`);
    }
  });

  test('contract wiring: package.json exports, bin targets, and commandSchemas/commandDescriptions stay in lockstep', async () => {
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
    assert.deepEqual(descNames, schemaNames, 'commandDescriptions keys must exactly match commandSchemas keys');

    for (const name of schemaNames) {
      assert.ok(typeof commandDescriptions[name] === 'string' && commandDescriptions[name].trim().length > 0, `empty description for ${name}`);
      assert.equal(typeof commandSchemas[name].safeParse, 'function', `invalid zod schema for ${name}`);
    }
  });
});
