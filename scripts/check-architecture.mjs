#!/usr/bin/env node
/**
 * Deterministic architecture & contract guardrails (static rail runner).
 * Enforces acyclic runtime dependencies, Workers/DOM isolation, layer boundaries,
 * secret encapsulation, and public package/command contract wiring with mutation self-checks.
 * Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import {
  checkDocsAndCliParity,
  loadRepoDocsCliSnapshot,
  runDocsCliParitySelfChecks,
} from './rails/docs-cli-parity.mjs';
import {
  FORBIDDEN_BRAND_TOKEN,
  checkOssPurityEntries,
  checkRepoOssPurity,
} from './rails/oss-purity.mjs';
import {
  buildImportGraph,
  buildRepoImportGraph,
  findCycles,
  findLintSuppressions,
  parseModuleImports,
  trackedFiles,
  transitiveClosure,
} from './rails/source-scanner.mjs';
import { checkSecretEncapsulation, runSecretEncapsulationSelfChecks } from './rails/secret-encapsulation.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const PURE_LEAF_AND_LAB_MODULES = [
  'src/types.ts',
  'src/errors.ts',
  'src/url-policy.ts',
  'src/safety-policy.ts',
  'src/safety-policy-core.ts',
  'src/redact.ts',
  'src/compact.ts',
  'src/cache-key.ts',
  'src/gpu-lab.ts',
  'src/gpu-lab/launch.ts',
  'src/gpu-lab/gpu-info.ts',
  'src/gpu-lab/canvas.ts',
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
  'src/secure-fs.ts',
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

const INTERNAL_BRAND = ['pol', 'ku'].join('');
const INTERNAL_BRAND_RE = new RegExp(INTERNAL_BRAND, 'i');
const PUBLIC_REPO_URL_RE = new RegExp(`github\\.com/${INTERNAL_BRAND}-learning/jev-browser`, 'gi');
const STANDALONE_OSS_POLICY_DOCS = new Set(['AGENTS.md']);

function checkStandaloneOssBoundary(entries) {
  const violations = [];
  for (const { file, content } of entries) {
    if (INTERNAL_BRAND_RE.test(file)) {
      violations.push(`${file}: filename contains forbidden internal identifier`);
    }
    if (STANDALONE_OSS_POLICY_DOCS.has(file)) continue;
    const scrubbed = content.replace(PUBLIC_REPO_URL_RE, '');
    if (INTERNAL_BRAND_RE.test(scrubbed)) {
      violations.push(`${file}: content contains forbidden internal identifier`);
    }
  }
  return violations;
}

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

const REDACTION_REQUIRED_CALLERS = [
  'src/cli.ts',
  'src/report.ts',
  'src/trajectory.ts',
  'src/mcp.ts',
  'src/node-stores.ts',
  'src/sqlite-store.ts',
  'src/cache-key.ts',
];

function checkRedactionWiring(importGraph, requiredCallers = REDACTION_REQUIRED_CALLERS) {
  const violations = [];
  for (const caller of requiredCallers) {
    const deps = importGraph.runtime.get(caller);
    if (!deps || !deps.includes('src/redact.ts')) {
      violations.push(`${caller} must import src/redact.ts for output/persistence redaction`);
    }
  }
  const redactDeps = transitiveClosure(importGraph.runtime, 'src/redact.ts');
  redactDeps.delete('src/redact.ts');
  for (const dep of redactDeps) {
    if (isNodeBuiltin(dep)) violations.push(`src/redact.ts must remain pure leaf without Node builtin ${dep}`);
    if (ORCHESTRATION_LAYERS.has(dep)) violations.push(`src/redact.ts must not import orchestration module ${dep}`);
  }
  return violations;
}

function checkPackageFilesPolicy(files) {
  const violations = [];
  if (!Array.isArray(files) || files.length === 0) {
    return ['package.json#files must be a non-empty array'];
  }
  let hasPublicDocsEntry = false;
  for (const entry of files) {
    if (typeof entry !== 'string') {
      violations.push(`package.json#files entry must be a string, got ${typeof entry}`);
      continue;
    }
    const normalized = entry.replace(/^\.\//, '');
    if (normalized === 'docs' || normalized === 'docs/' || normalized === 'docs/**' || normalized === 'docs/**/*') {
      violations.push(`package.json#files must not pack docs wholesale (${entry}); use "docs/*.md"`);
    } else if (/^docs\/(?:plans|superpowers|releases)(?:\/|$)/.test(normalized)) {
      violations.push(`package.json#files must not pack internal docs path (${entry})`);
    } else if (/^docs\/[^/]+\.md$/.test(normalized) || normalized === 'docs/*.md') {
      hasPublicDocsEntry = true;
    } else if (normalized.startsWith('docs/')) {
      violations.push(`package.json#files must only include top-level docs/*.md entries, found (${entry})`);
    }
  }
  if (!hasPublicDocsEntry) {
    violations.push('package.json#files must explicitly include public top-level docs (e.g. "docs/*.md")');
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

await check('redaction-wiring', () => {
  assert.deepEqual(checkRedactionWiring(graph), []);

  const missingImport = buildImportGraph(['src/cli.ts', 'src/redact.ts'], file =>
    file === 'src/cli.ts' ? 'export const run = () => 1;' : 'export const redactString = (s: string) => s;',
  );
  assert.ok(
    checkRedactionWiring(missingImport, ['src/cli.ts']).length > 0,
    'mutation check: redaction-wiring must fail when a required caller omits src/redact.ts',
  );

  const impureLeaf = buildImportGraph(['src/cli.ts', 'src/redact.ts'], file =>
    file === 'src/cli.ts'
      ? "import { redactString } from './redact.js'; export const r = redactString;"
      : "import { readFileSync } from 'node:fs'; export const redactString = (s: string) => String(readFileSync) + s;",
  );
  assert.ok(
    checkRedactionWiring(impureLeaf, ['src/cli.ts']).length > 0,
    'mutation check: redaction-wiring must fail when src/redact.ts imports a Node builtin',
  );
});

await check('secret-encapsulation', () => {
  const filesWithSources = srcFiles.map(file => [file, readFileSync(path.join(REPO_ROOT, file), 'utf8')]);
  assert.deepEqual(checkSecretEncapsulation(filesWithSources), []);
  runSecretEncapsulationSelfChecks();
});

await check('oss-purity', () => {
  const result = checkRepoOssPurity(REPO_ROOT);
  assert.ok(result.fileCount > 0, 'oss-purity must scan tracked repository files');
  assert.deepEqual(result.violations, []);

  const badFilename = checkOssPurityEntries([
    { file: `test/${FORBIDDEN_BRAND_TOKEN}-production.test.mjs`, content: 'export const ok = true;\n' },
  ]);
  assert.equal(badFilename.length, 1, 'mutation check: oss-purity must catch forbidden filenames');

  const badContent = checkOssPurityEntries([
    { file: 'test/sample.test.mjs', content: `const url = 'https://app.${FORBIDDEN_BRAND_TOKEN}.dev/login';\n` },
  ]);
  assert.equal(badContent.length, 1, 'mutation check: oss-purity must catch forbidden file contents');

  const allowedRepoUrl = checkOssPurityEntries([
    { file: 'package.json', content: `{"url":"https://github.com/${FORBIDDEN_BRAND_TOKEN}-learning/jev-browser.git"}\n` },
  ]);
  assert.deepEqual(allowedRepoUrl, [], 'oss-purity must allow canonical GitHub repository URL in package.json');

  const forbiddenInPackageJson = checkOssPurityEntries([
    { file: 'package.json', content: `{"homepage":"https://app.${FORBIDDEN_BRAND_TOKEN}.dev"}\n` },
  ]);
  assert.equal(forbiddenInPackageJson.length, 1, 'mutation check: oss-purity must still catch forbidden domains in package.json');
});

await check('optional-sdk-isolation', () => {
  const sdkImportRe = /['"]@typesafe-ai\/sdk(?:\/[^'"]*)?['"]/;
  const leakedSrc = srcFiles.filter(file => file !== 'src/decision.ts' && sdkImportRe.test(readFileSync(path.join(REPO_ROOT, file), 'utf8')));
  assert.deepEqual(leakedSrc, [], `Only src/decision.ts may reference @typesafe-ai/sdk, found: ${leakedSrc.join(', ')}`);

  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const dtsFiles = new Set(['dist/decision.d.ts']);
  for (const target of Object.values(pkg.exports)) {
    if (typeof target !== 'string' && target.types) dtsFiles.add(target.types.replace(/^\.\//, ''));
  }
  const leakedDts = [...dtsFiles].filter(file => sdkImportRe.test(readFileSync(path.join(REPO_ROOT, file), 'utf8')));
  assert.deepEqual(leakedDts, [], `Public .d.ts files must not import optional @typesafe-ai/sdk, found: ${leakedDts.join(', ')}`);
});

await check('standalone-oss-boundary', () => {
  const repoEntries = trackedFiles(REPO_ROOT)
    .filter(file => existsSync(path.join(REPO_ROOT, file)))
    .map(file => ({ file, content: readFileSync(path.join(REPO_ROOT, file), 'utf8') }));
  assert.deepEqual(checkStandaloneOssBoundary(repoEntries), []);

  const syntheticLeak = checkStandaloneOssBoundary([
    { file: `test/${INTERNAL_BRAND}-leak.test.mjs`, content: 'export const ok = true;' },
    { file: 'src/leak.ts', content: `export const host = 'app.${INTERNAL_BRAND}.dev';` },
  ]);
  assert.equal(
    syntheticLeak.length,
    2,
    'mutation check: standalone-oss-boundary must catch leaked filenames and content',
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

await check('package-files-policy', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(checkPackageFilesPolicy(pkg.files), []);

  const invalidCases = [
    ['wholesale docs', ['dist', 'docs']],
    ['wholesale docs slash', ['dist', 'docs/']],
    ['recursive docs glob', ['dist', 'docs/**']],
    ['internal plans dir', ['dist', 'docs/*.md', 'docs/plans/']],
    ['internal superpowers file', ['dist', 'docs/*.md', 'docs/superpowers/specs/design.md']],
    ['internal releases dir', ['dist', 'docs/*.md', 'docs/releases/0.18.3.md']],
    ['missing public docs', ['dist', 'README.md']],
  ];
  for (const [label, mutatedFiles] of invalidCases) {
    assert.ok(
      checkPackageFilesPolicy(mutatedFiles).length > 0,
      `mutation check (${label}): package-files-policy must reject mutated package.json#files`,
    );
  }
});

await check('docs-cli-parity', async () => {
  const { capabilityNames } = await import('../dist/capabilities.js');
  const snapshot = loadRepoDocsCliSnapshot(REPO_ROOT, capabilityNames);
  assert.ok(snapshot.browserMethods.length >= 25, `expected >= 25 public JevBrowser methods, got ${snapshot.browserMethods.length}`);
  assert.ok(snapshot.cliSubcommands.includes('skills get'), 'CLI subcommand extractor must detect skills get');
  assert.ok(snapshot.cliSubcommands.includes('export-playwright'), 'CLI subcommand extractor must detect export-playwright');
  assert.deepEqual(checkDocsAndCliParity(snapshot), []);
  runDocsCliParitySelfChecks(snapshot);
});

if (failures.length > 0) {
  console.error('Architecture guardrail checks failed:\n' + failures.map(f => `  - ${f}`).join('\n'));
  process.exit(1);
}

console.log(
  `check:arch passed (${srcFiles.length} src modules, ${commandCount} commands, AST scanner, cycles, boundaries, secrets & contracts verified with mutation self-checks).`,
);
