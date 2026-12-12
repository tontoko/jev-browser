import assert from 'node:assert/strict';
import {
  checkDomBundlePurity,
  checkLayerBoundaries,
  checkOptionalSdkIsolation,
  checkTraceIsolation,
  checkWorkersBoundary,
} from './architecture-checks.mjs';
import { buildImportGraph, findLintSuppressions, parseModuleImports } from './source-scanner.mjs';

export const INDIRECT_LOADER_MUTATIONS = [
  [
    'aliased createRequire import',
    "import { createRequire as cr } from 'node:module'; const req = cr(import.meta.url); export const h = req('playwright-core');",
  ],
  [
    'namespace createRequire',
    "import * as m from 'node:module'; const { createRequire: cr } = m; let req; req = cr(import.meta.url); export const h = req('node:fs');",
  ],
  ['destructured getBuiltinModule', "const { getBuiltinModule: load } = process; export const h = load('fs');"],
  ['aliased getBuiltinModule', "const load = globalThis.process.getBuiltinModule; export const h = load('node:sqlite');"],
  ['computed getBuiltinModule', "export const h = (k: string) => process[k]('fs');"],
  ['Reflect.get getBuiltinModule', "const load = Reflect.get(process, 'getBuiltinModule'); export const h = load('fs');"],
  ['Reflect.get dynamic key', "export const h = (k: string) => Reflect.get(process, k)('fs');"],
  ['Function constructor', "export const h = new Function('return 1');"],
  ['Function call', "export const h = Function('return 1');"],
  ['globalThis.Function', "export const h = globalThis.Function('return 1');"],
  ['eval call', "export const h = eval('1');"],
  ['indirect eval', "export const h = (0, eval)('1');"],
  ['globalThis.eval', "export const h = globalThis.eval('1');"],
];

export function runScannerNegativeFixtures() {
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

  const aliasedCreateRequire = parseModuleImports(
    'src/fixture.ts',
    `import { createRequire as cr } from 'node:module'; const fn = cr; let req; req = fn(import.meta.url); req('playwright-core'); req.resolve('node:fs');`,
  );
  assert.ok(aliasedCreateRequire.dynamicRuntime.includes('playwright-core'), 'must track aliased/reassigned createRequire');
  assert.ok(aliasedCreateRequire.dynamicRuntime.includes('node:fs'), 'must track aliased createRequire.resolve');

  const namespaceCreateRequire = parseModuleImports(
    'src/fixture.ts',
    `import * as m from 'node:module'; const { createRequire: mk } = m; export const load = (x: string) => mk(import.meta.url)(x);`,
  );
  assert.equal(namespaceCreateRequire.unresolvedDynamic.length, 1, 'must flag unresolved aliased createRequire(x)');

  const builtinModuleCall = parseModuleImports(
    'src/fixture.ts',
    `const fs = process.getBuiltinModule('fs'); const sqlite = globalThis.process.getBuiltinModule('node:sqlite');`,
  );
  assert.ok(builtinModuleCall.dynamicRuntime.includes('fs'), 'must detect process.getBuiltinModule(bare)');
  assert.ok(builtinModuleCall.dynamicRuntime.includes('node:sqlite'), 'must detect process.getBuiltinModule(node:*)');

  const indirectBuiltin = parseModuleImports(
    'src/fixture.ts',
    `const { getBuiltinModule: g1 } = process; const g2 = globalThis.process.getBuiltinModule; const g3 = Reflect.get(process, 'getBuiltinModule'); g1('fs'); g2('node:sqlite'); g3('node:child_process');`,
  );
  assert.ok(indirectBuiltin.dynamicRuntime.includes('fs'), 'must detect destructured getBuiltinModule');
  assert.ok(indirectBuiltin.dynamicRuntime.includes('node:sqlite'), 'must detect aliased getBuiltinModule');
  assert.ok(indirectBuiltin.dynamicRuntime.includes('node:child_process'), 'must detect Reflect.get getBuiltinModule');

  const computedAndEval = parseModuleImports(
    'src/fixture.ts',
    `export function f(k: string) { process[k]('fs'); Reflect.get(process, k)('fs'); eval('1'); (0, eval)('1'); Function('1'); new Function('1'); globalThis.eval('1'); globalThis.Function('1'); }`,
  );
  assert.ok(
    computedAndEval.unresolvedDynamic.length >= 8,
    `must flag computed getBuiltinModule, Reflect.get, eval, and Function (got ${computedAndEval.unresolvedDynamic.length})`,
  );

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

  const tsImportType = parseModuleImports(
    'src/fixture.ts',
    `export type Sdk = import('@typesafe-ai/sdk').Client; export type Pw = typeof import('@playwright/test');`,
  );
  assert.ok(tsImportType.typeOnly.includes('@typesafe-ai/sdk'), 'must detect TSImportType in typeOnly');
  assert.ok(tsImportType.all.includes('@playwright/test'), 'must detect typeof import() TSImportType in all');
  assert.deepEqual(tsImportType.runtime, [], 'TSImportType must not be treated as runtime import');

  const templateSuppression = findLintSuppressions('src/fixture.ts', 'const s = `${/* @ts-ignore */ 1}`;');
  assert.equal(templateSuppression.length, 1, 'must detect suppression inside template expression');

  const regexSuppression = findLintSuppressions('src/fixture.ts', "function f() { return /'/; // biome-ignore lint: x\n}");
  assert.equal(regexSuppression.length, 1, 'must detect suppression after keyword-preceded regex literal');
}

export function runWorkersBoundarySelfChecks() {
  const syntheticCases = [
    ['transitive node:sqlite', "import { DatabaseSync } from 'node:sqlite'; export const h = DatabaseSync;"],
    ['transitive playwright-core', 'export const h = () => import(`playwright-core`);'],
    ['transitive node:fs', "const s = '/*'; import { readFileSync } from 'node:fs'; export const h = readFileSync;"],
    ['transitive getBuiltinModule', "export const h = process.getBuiltinModule('fs');"],
    ['transitive createRequire', "import { createRequire } from 'node:module'; export const h = createRequire(import.meta.url)('playwright-core');"],
    ['unresolved dynamic import', 'export const h = (m: string) => import(m);'],
    ...INDIRECT_LOADER_MUTATIONS,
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
}

export function runDomBundlePuritySelfChecks() {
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

  for (const [label, helperSource] of INDIRECT_LOADER_MUTATIONS) {
    const synthetic = buildImportGraph(['src/dom.ts', 'src/dom-helper.ts'], file =>
      file === 'src/dom.ts' ? "import { h } from './dom-helper.js'; export const d = h;" : helperSource,
    );
    assert.ok(
      checkDomBundlePurity(synthetic).length > 0,
      `mutation check (${label}): dom-bundle-purity must reject synthetic violation`,
    );
  }
}

export function runLayerBoundariesSelfChecks() {
  const transitiveLeak = buildImportGraph(['src/compact.ts', 'src/mid.ts', 'src/browser.ts'], file => {
    if (file === 'src/compact.ts') return "import { m } from './mid.js'; export const c = m;";
    if (file === 'src/mid.ts') return "import { b } from './browser.js'; export const m = b;";
    return 'export const b = 1;';
  });
  assert.ok(
    checkLayerBoundaries(transitiveLeak, ['src/compact.ts']).length > 0,
    'mutation check: layer-boundaries must catch transitive leaks into orchestration layers',
  );

  const layerMutations = [
    ['aliased createRequire to browser', "import { createRequire as cr } from 'node:module'; export const m = cr(import.meta.url)('./browser.js');"],
    ['destructured getBuiltinModule unresolved', "const { getBuiltinModule: g } = process; export const m = (x: string) => g(x);"],
    ['aliased getBuiltinModule unresolved', "const g = globalThis.process.getBuiltinModule; export const m = (x: string) => g(x);"],
    ['computed getBuiltinModule', "export const m = (k: string) => process[k]('fs');"],
    ['Reflect.get unresolved', "export const m = (k: string) => Reflect.get(process, k)('fs');"],
    ['Function constructor', "export const m = new Function('return 1');"],
    ['eval call', "export const m = (0, eval)('1');"],
  ];
  for (const [label, midSource] of layerMutations) {
    const synthetic = buildImportGraph(['src/compact.ts', 'src/mid.ts'], file =>
      file === 'src/compact.ts' ? "import { m } from './mid.js'; export const c = m;" : midSource,
    );
    assert.ok(
      checkLayerBoundaries(synthetic, ['src/compact.ts']).length > 0,
      `mutation check (${label}): layer-boundaries must reject synthetic violation`,
    );
  }
}

export function runTraceIsolationSelfChecks() {
  const traceMutations = [
    [
      'src/replay/actor-pool.ts @playwright/test leak',
      ['src/trace.ts', 'src/replay/actor-pool.ts'],
      file =>
        file === 'src/trace.ts'
          ? "export { ActorSessionPool } from './replay/actor-pool.js';"
          : "import { expect } from '@playwright/test'; export const ActorSessionPool = expect;",
    ],
    [
      'deep transitive playwright/test leak',
      ['src/trace.ts', 'src/replay/actor-pool.ts', 'src/replay/deep.ts'],
      file => {
        if (file === 'src/trace.ts') return "export { ActorSessionPool } from './replay/actor-pool.js';";
        if (file === 'src/replay/actor-pool.ts') return "export { helper as ActorSessionPool } from './deep.js';";
        return "import type { TestInfo } from 'playwright/test'; export type helper = TestInfo;";
      },
    ],
    [
      'src/replay/actor-pool.ts unresolved dynamic import',
      ['src/trace.ts', 'src/replay/actor-pool.ts'],
      file =>
        file === 'src/trace.ts'
          ? "export { ActorSessionPool } from './replay/actor-pool.js';"
          : 'export const ActorSessionPool = (m: string) => import(m);',
    ],
  ];
  for (const [label, files, reader] of traceMutations) {
    const mutated = buildImportGraph(files, reader);
    assert.ok(
      checkTraceIsolation(mutated).length > 0,
      `mutation check (${label}): trace-isolation must reject transitive violation`,
    );
  }
}

export function runOptionalSdkIsolationSelfChecks() {
  const emptyGraph = buildImportGraph([], () => '');
  const templateLeakSrc = buildImportGraph(
    ['src/helper.ts'],
    () => 'export const load = () => import(`@typesafe-ai/sdk`);',
  );
  assert.ok(
    checkOptionalSdkIsolation(templateLeakSrc, emptyGraph).length > 0,
    'mutation check: optional-sdk-isolation must catch template-literal import() in src/',
  );

  const importTypeLeakSrc = buildImportGraph(
    ['src/helper.ts'],
    () => "export type Client = import('@typesafe-ai/sdk').Client;",
  );
  assert.ok(
    checkOptionalSdkIsolation(importTypeLeakSrc, emptyGraph).length > 0,
    'mutation check: optional-sdk-isolation must catch TSImportType leak in src/',
  );

  const nestedDtsLeak = buildImportGraph(
    ['dist/nested/helper.d.ts'],
    () => "import type { Client } from '@typesafe-ai/sdk'; export type H = Client;",
  );
  assert.ok(
    checkOptionalSdkIsolation(emptyGraph, nestedDtsLeak).length > 0,
    'mutation check: optional-sdk-isolation must catch nested dist/**/*.d.ts import leak',
  );

  const nestedDtsImportTypeLeak = buildImportGraph(
    ['dist/nested/query.d.ts'],
    () => "export type H = import('@typesafe-ai/sdk/subpath').Client;",
  );
  assert.ok(
    checkOptionalSdkIsolation(emptyGraph, nestedDtsImportTypeLeak).length > 0,
    'mutation check: optional-sdk-isolation must catch nested dist/**/*.d.ts TSImportType leak',
  );
}
