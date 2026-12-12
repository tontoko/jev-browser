#!/usr/bin/env node
/**
 * Deterministic architecture & contract guardrails (static rail runner).
 * Enforces acyclic runtime dependencies, Workers/DOM isolation, layer boundaries,
 * secret encapsulation, and public package/command contract wiring with mutation self-checks.
 * Run via `npm run check:arch`.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  runDomBundlePuritySelfChecks,
  runLayerBoundariesSelfChecks,
  runOptionalSdkIsolationSelfChecks,
  runScannerNegativeFixtures,
  runTraceIsolationSelfChecks,
  runWorkersBoundarySelfChecks,
} from './rails/arch-self-checks.mjs';
import {
  checkCommandContracts,
  checkDomBundlePurity,
  checkLayerBoundaries,
  checkOptionalSdkIsolation,
  checkPackageFilesPolicy,
  checkRedactionWiring,
  checkTraceIsolation,
  checkWorkersBoundary,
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

function collectDtsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectDtsFiles(full, out);
    else if (entry.name.endsWith('.d.ts')) out.push(path.relative(REPO_ROOT, full).replaceAll('\\', '/'));
  }
  return out.sort();
}

await check('scanner-negative-fixtures', () => {
  runScannerNegativeFixtures();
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
  runWorkersBoundarySelfChecks();
});

await check('dom-bundle-purity', () => {
  assert.deepEqual(checkDomBundlePurity(graph), []);
  runDomBundlePuritySelfChecks();
});

await check('layer-boundaries', () => {
  assert.deepEqual(checkLayerBoundaries(graph), []);
  runLayerBoundariesSelfChecks();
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

  assert.deepEqual(checkTraceIsolation(graph), []);
  runTraceIsolationSelfChecks();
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
  const dtsFiles = collectDtsFiles(path.join(REPO_ROOT, 'dist'));
  assert.ok(dtsFiles.length >= 80, `expected >= 80 emitted dist/**/*.d.ts files, got ${dtsFiles.length}`);
  const dtsGraph = buildRepoImportGraph(REPO_ROOT, dtsFiles);
  assert.deepEqual(checkOptionalSdkIsolation(graph, dtsGraph), []);
  runOptionalSdkIsolationSelfChecks();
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
