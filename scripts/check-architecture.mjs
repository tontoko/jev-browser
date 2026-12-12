#!/usr/bin/env node
/**
 * Deterministic architecture & contract guardrails (static rail runner).
 * Enforces acyclic runtime dependencies, Workers/DOM isolation, layer boundaries,
 * secret encapsulation, and public package/command contract wiring with mutation self-checks.
 * Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  checkCommandContracts,
  checkDomBundlePurity,
  checkLayerBoundaries,
  checkPackageFilesPolicy,
  checkRedactionWiring,
  checkWorkersBoundary,
  findUndescribedSchemaProperties,
} from './rails/architecture-checks.mjs';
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

await check('mcp-schema-descriptions', async () => {
  const [{ Client, InMemoryTransport }, { createMcpServer }] = await Promise.all([
    import('@modelcontextprotocol/client'),
    import('../dist/mcp.js'),
  ]);
  const server = createMcpServer(
    async () => {
      throw new Error('Unexpected browser startup during schema check');
    },
    { toolProfile: 'full', vision: true },
  );
  const client = new Client({ name: 'check-architecture', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(st);
    await client.connect(ct);
    const { tools } = await client.listTools();
    assert.equal(tools.length, commandCount, `expected ${commandCount} MCP tools with vision: true, got ${tools.length}`);
    const undescribed = tools.flatMap(tool => findUndescribedSchemaProperties(tool.name, tool.inputSchema));
    assert.deepEqual(undescribed, [], `undescribed MCP schema properties: ${undescribed.join(', ')}`);
  } finally {
    await client.close();
    await server.close();
  }

  const syntheticSchema = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        description: 'Outer list.',
        items: {
          type: 'object',
          properties: {
            ok: { type: 'string', description: 'Described.' },
            missing: { type: 'string' },
          },
        },
      },
      extra: {
        type: 'object',
        description: 'Map of entries.',
        additionalProperties: {
          anyOf: [
            { type: 'string' },
            { type: 'object', properties: { nested: { type: 'boolean' } } },
          ],
        },
      },
    },
  };
  assert.deepEqual(
    findUndescribedSchemaProperties('browser_synthetic', syntheticSchema),
    ['browser_synthetic.items[].missing', 'browser_synthetic.extra.*.anyOf[1].nested'],
    'mutation check: recursive schema checker must catch undescribed nested properties',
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
