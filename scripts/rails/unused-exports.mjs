import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseSource, trackedFiles } from './source-scanner.mjs';

const SCANNED_FILE_RE = /^(?:src|scripts|test|examples)\/.*\.[cm]?[jt]s$/;
const CHECKED_MODULE_RE = /^(?:src|scripts\/rails)\//;

function normalizeEntryTarget(target) {
  if (typeof target !== 'string') return undefined;
  const cleaned = target.replace(/^\.\//, '');
  if (cleaned.startsWith('dist/')) {
    return cleaned.replace(/^dist\//, 'src/').replace(/\.(?:js|mjs|cjs|d\.ts)$/, '.ts');
  }
  return cleaned;
}

function deriveExcludedEntrypoints(pkg) {
  const entrypoints = new Set(['src/dom.ts']);
  for (const target of Object.values(pkg?.exports ?? {})) {
    const raw = typeof target === 'string' ? target : target?.import;
    const mapped = normalizeEntryTarget(raw);
    if (mapped) entrypoints.add(mapped);
  }
  if (typeof pkg?.bin === 'string') {
    const mapped = normalizeEntryTarget(pkg.bin);
    if (mapped) entrypoints.add(mapped);
  } else {
    for (const binPath of Object.values(pkg?.bin ?? {})) {
      const mapped = normalizeEntryTarget(binPath);
      if (mapped) entrypoints.add(mapped);
    }
  }
  return entrypoints;
}

function resolveModuleTarget(fromFile, spec, fileSet) {
  if (!spec || !spec.startsWith('.')) return undefined;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  if (fileSet.has(joined)) return joined;
  if (joined.startsWith('dist/')) {
    const asTs = joined.replace(/^dist\//, 'src/').replace(/\.(?:js|mjs|cjs|d\.ts)$/, '.ts');
    if (fileSet.has(asTs)) return asTs;
    const asIndex = joined.replace(/^dist\//, 'src/').replace(/\.(?:js|mjs|cjs|d\.ts)$/, '/index.ts');
    if (fileSet.has(asIndex)) return asIndex;
  }
  if (joined.endsWith('.js')) {
    const asTs = joined.replace(/\.js$/, '.ts');
    if (fileSet.has(asTs)) return asTs;
  }
  return undefined;
}

function extractStaticString(node) {
  if (!node) return undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  if (node.type === 'TSLiteralType') return extractStaticString(node.literal);
  return undefined;
}

function symbolName(node) {
  if (!node) return undefined;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return undefined;
}

function collectPatternNames(node, out) {
  if (!node) return;
  if (node.type === 'Identifier') {
    out.push(node.name);
  } else if (node.type === 'ObjectPattern') {
    for (const prop of node.properties) {
      if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
      else collectPatternNames(prop.value, out);
    }
  } else if (node.type === 'ArrayPattern') {
    for (const el of node.elements) collectPatternNames(el, out);
  } else if (node.type === 'AssignmentPattern') {
    collectPatternNames(node.left, out);
  } else if (node.type === 'RestElement') {
    collectPatternNames(node.argument, out);
  }
}

function extractDestructuredObjectKeys(pattern) {
  if (!pattern || pattern.type !== 'ObjectPattern') return undefined;
  const keys = [];
  for (const prop of pattern.properties) {
    if (prop.type !== 'Property') return undefined;
    const key = prop.computed ? extractStaticString(prop.key) : symbolName(prop.key);
    if (!key) return undefined;
    keys.push(key);
  }
  return keys;
}

function walkAstWithAncestors(node, ancestors, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAstWithAncestors(item, ancestors, visit);
    return;
  }
  if (typeof node.type === 'string') {
    visit(node, ancestors);
    ancestors.push(node);
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (child && typeof child === 'object') walkAstWithAncestors(child, ancestors, visit);
  }
  if (typeof node.type === 'string') {
    ancestors.pop();
  }
}

function inspectModule(file, source, fileSet, markUsed) {
  const { program } = parseSource(file, source);
  const namedExports = [];

  for (const stmt of program.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.source) {
        const target = resolveModuleTarget(file, stmt.source.value, fileSet);
        for (const spec of stmt.specifiers) {
          const imported = symbolName(spec.local);
          const exported = symbolName(spec.exported);
          if (imported) markUsed(target, imported);
          if (exported) {
            const isType = stmt.exportKind === 'type' || spec.exportKind === 'type';
            namedExports.push({ name: exported, kind: isType ? 'type' : 're-export' });
          }
        }
      } else if (stmt.declaration) {
        const decl = stmt.declaration;
        if (decl.type === 'VariableDeclaration') {
          for (const item of decl.declarations) {
            const names = [];
            collectPatternNames(item.id, names);
            for (const name of names) namedExports.push({ name, kind: 'value' });
          }
        } else if (decl.type === 'TSInterfaceDeclaration' || decl.type === 'TSTypeAliasDeclaration') {
          if (decl.id?.name) namedExports.push({ name: decl.id.name, kind: 'type' });
        } else if (decl.id?.name) {
          namedExports.push({ name: decl.id.name, kind: 'value' });
        }
      } else {
        for (const spec of stmt.specifiers) {
          const exported = symbolName(spec.exported);
          if (exported) {
            const isType = stmt.exportKind === 'type' || spec.exportKind === 'type';
            namedExports.push({ name: exported, kind: isType ? 'type' : 'value' });
          }
        }
      }
    } else if (stmt.type === 'ExportAllDeclaration') {
      const target = resolveModuleTarget(file, stmt.source.value, fileSet);
      markUsed(target, '*');
      const exported = symbolName(stmt.exported);
      if (exported) {
        namedExports.push({ name: exported, kind: stmt.exportKind === 'type' ? 'type' : 're-export' });
      }
    }
  }

  walkAstWithAncestors(program, [], (node, ancestors) => {
    if (node.type === 'ImportDeclaration') {
      const target = resolveModuleTarget(file, node.source.value, fileSet);
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportNamespaceSpecifier') markUsed(target, '*');
        else if (spec.type === 'ImportDefaultSpecifier') markUsed(target, 'default');
        else if (spec.type === 'ImportSpecifier') {
          const imported = symbolName(spec.imported);
          if (imported) markUsed(target, imported);
        }
      }
      return;
    }

    if (node.type === 'ImportExpression') {
      const target = resolveModuleTarget(file, extractStaticString(node.source), fileSet);
      if (!target) return;
      const parent = ancestors.at(-1);
      const grandparent = ancestors.at(-2);
      if (
        parent?.type === 'AwaitExpression' &&
        grandparent?.type === 'VariableDeclarator' &&
        grandparent.init === parent &&
        grandparent.id?.type === 'ObjectPattern'
      ) {
        const keys = extractDestructuredObjectKeys(grandparent.id);
        if (keys) {
          for (const key of keys) markUsed(target, key);
          return;
        }
      }
      markUsed(target, '*');
      return;
    }

    if (node.type === 'TSImportType') {
      const target = resolveModuleTarget(file, extractStaticString(node.argument ?? node.source), fileSet);
      if (!target) return;
      if (node.qualifier?.type === 'Identifier') markUsed(target, node.qualifier.name);
      else markUsed(target, '*');
    }
  });

  return namedExports;
}

function checkUnusedInternalExports(filesWithSources, pkg) {
  const fileSet = new Set(filesWithSources.map(([file]) => file));
  const entrypoints = deriveExcludedEntrypoints(pkg);
  const exportsByFile = new Map();
  const usedByFile = new Map();

  const markUsed = (target, name) => {
    if (!target) return;
    let used = usedByFile.get(target);
    if (!used) {
      used = new Set();
      usedByFile.set(target, used);
    }
    used.add(name);
  };

  for (const [file, source] of filesWithSources) {
    exportsByFile.set(file, inspectModule(file, source, fileSet, markUsed));
  }

  const violations = [];
  for (const [file, namedExports] of exportsByFile.entries()) {
    if (!CHECKED_MODULE_RE.test(file) || entrypoints.has(file)) continue;
    const used = usedByFile.get(file);
    if (used?.has('*')) continue;
    for (const item of namedExports) {
      if (!used?.has(item.name)) {
        violations.push(`${file}: unused internal ${item.kind} export "${item.name}"`);
      }
    }
  }
  return violations.sort();
}

/** Scans tracked repository files and reports named exports in non-entrypoint src/ or scripts/rails/ modules with zero importers. */
export function checkRepoUnusedInternalExports(repoRoot) {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const files = trackedFiles(repoRoot, rel => SCANNED_FILE_RE.test(rel) && !rel.endsWith('.d.ts'));
  const filesWithSources = files.map(file => [file, readFileSync(path.join(repoRoot, file), 'utf8')]);
  return {
    fileCount: files.length,
    violations: checkUnusedInternalExports(filesWithSources, pkg),
  };
}

/** Runs mutation self-checks proving unused internal exports are caught without false positives. */
export function runUnusedExportsSelfChecks() {
  const samplePkg = {
    exports: {
      '.': { import: './dist/index.js', types: './dist/index.d.ts' },
    },
    bin: {
      'jev-browser': 'dist/cli.js',
    },
  };

  const unusedValue = checkUnusedInternalExports(
    [
      ['src/internal.ts', 'export const deadValue = 1; export const liveValue = 2;'],
      ['src/index.ts', "import { liveValue } from './internal.js'; export const api = liveValue;"],
    ],
    samplePkg,
  );
  assert.equal(unusedValue.length, 1, 'mutation check: must catch unused value export');
  assert.match(unusedValue[0], /deadValue/);

  const unusedType = checkUnusedInternalExports(
    [
      ['src/internal.ts', 'export interface DeadType { x: number } export type LiveType = string;'],
      ['src/index.ts', "import type { LiveType } from './internal.js'; export type PublicType = LiveType;"],
    ],
    samplePkg,
  );
  assert.equal(unusedType.length, 1, 'mutation check: must catch unused type export');
  assert.match(unusedType[0], /DeadType/);

  const unusedShim = checkUnusedInternalExports(
    [
      ['src/core.ts', 'export function helper() { return 1; }'],
      ['src/shim.ts', "export { helper } from './core.js';"],
    ],
    samplePkg,
  );
  assert.equal(unusedShim.length, 1, 'mutation check: must catch unused re-export shim');
  assert.match(unusedShim[0], /^src\/shim\.ts:.*helper/);

  const usedDistImport = checkUnusedInternalExports(
    [
      ['src/internal.ts', 'export const fromTest = 1; export const fromScript = 2;'],
      ['test/internal.test.mjs', "import { fromTest } from '../dist/internal.js'; console.log(fromTest);"],
      ['scripts/check.mjs', "const { fromScript } = await import('../dist/internal.js'); console.log(fromScript);"],
    ],
    samplePkg,
  );
  assert.deepEqual(usedDistImport, [], 'mutation check: must map dist/*.js imports back to src/*.ts');

  const excludedEntrypoints = checkUnusedInternalExports(
    [
      ['src/index.ts', 'export const publicApi = 1;'],
      ['src/cli.ts', 'export const cliMain = 2;'],
      ['src/dom.ts', 'export const domEntry = 3;'],
    ],
    samplePkg,
  );
  assert.deepEqual(excludedEntrypoints, [], 'mutation check: must exclude package.json exports, bin, and src/dom.ts');

  const wildcardConsumers = checkUnusedInternalExports(
    [
      ['src/ns.ts', 'export const a = 1; export const b = 2;'],
      ['src/star.ts', 'export const c = 3; export const d = 4;'],
      ['src/dyn.ts', 'export const e = 5; export const f = 6;'],
      ['src/index.ts', "import * as ns from './ns.js'; export * from './star.js'; export const load = () => import('./dyn.js'); export { ns };"],
    ],
    samplePkg,
  );
  assert.deepEqual(
    wildcardConsumers,
    [],
    'mutation check: namespace imports, star re-exports, and non-destructured dynamic imports must consume all exports',
  );

  const unusedRail = checkUnusedInternalExports(
    [
      ['scripts/rails/helper.mjs', 'export const deadRail = 1; export const usedRail = 2;'],
      ['scripts/check.mjs', "import { usedRail } from './rails/helper.mjs'; console.log(usedRail);"],
    ],
    samplePkg,
  );
  assert.equal(unusedRail.length, 1, 'mutation check: must catch unused exports in scripts/rails/');
  assert.match(unusedRail[0], /deadRail/);
}
