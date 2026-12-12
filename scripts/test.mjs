import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_DIR = fileURLToPath(new URL('../test/', import.meta.url));

const BROWSER_OR_DAEMON_PATTERNS = [
  /import\s*\{[^}]*\bfixtureBrowser\b[^}]*\}\s*from\s*['"]\.\/helpers\.mjs['"]/s,
  /from\s+['"](?:playwright-core|@playwright\/test)['"]/,
  /\bJevBrowser\.launch\b/,
  /dist\/(?:cli|mcp-stdio|session-worker)\.js|\bStdioClientTransport\b/,
  /\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(/,
];

export function classifyTestSource(source) {
  return BROWSER_OR_DAEMON_PATTERNS.some(pattern => pattern.test(source)) ? 'browser' : 'unit';
}

export function partitionTestFiles(testDir = TEST_DIR) {
  const files = readdirSync(testDir)
    .filter(name => name.endsWith('.test.mjs'))
    .sort();
  const unit = [];
  const browser = [];
  for (const name of files) {
    const source = readFileSync(resolve(testDir, name), 'utf8');
    const relPath = `test/${name}`;
    if (classifyTestSource(source) === 'browser') browser.push(relPath);
    else unit.push(relPath);
  }
  return { unit, browser };
}

function parsePositiveInt(value) {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function defaultConcurrency({
  platform = process.platform,
  browser = process.env.JEV_BROWSER ?? 'chromium',
  cpus = availableParallelism(),
  env = process.env,
} = {}) {
  const unitOverride = parsePositiveInt(env.JEV_UNIT_CONCURRENCY);
  const browserOverride = parsePositiveInt(env.JEV_BROWSER_CONCURRENCY);
  const unit = unitOverride ?? Math.min(4, Math.max(2, cpus));
  const browserCap = platform === 'linux' && browser === 'chromium' ? 3 : 2;
  const browserCount = browserOverride ?? Math.min(browserCap, Math.max(1, Math.floor(cpus / 2)));
  return { unit, browser: browserCount };
}

function runTestBatch(files, { concurrency, extraArgs }) {
  if (files.length === 0) return 0;
  const hasExplicitConcurrency = extraArgs.some(
    arg => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='),
  );
  const args = [
    '--test',
    ...(process.env.CI ? ['--test-reporter=tap'] : []),
    ...(hasExplicitConcurrency ? [] : [`--test-concurrency=${concurrency}`]),
    '--test-timeout=60000',
    ...extraArgs,
    ...files,
  ];
  const result = spawnSync(process.execPath, args, {
    stdio: 'inherit',
    cwd: REPO_ROOT,
    env: process.env,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function main() {
  const cliArgs = process.argv.slice(2);
  const explicitFiles = cliArgs.filter(arg => !arg.startsWith('-'));
  const extraFlags = cliArgs.filter(arg => arg.startsWith('-'));
  const concurrency = defaultConcurrency();

  if (explicitFiles.length > 0) {
    process.exitCode = runTestBatch(explicitFiles, {
      concurrency: concurrency.browser,
      extraArgs: extraFlags,
    });
    return;
  }

  // Explicit files avoid platform-specific shell glob expansion on Windows/Node 22.
  const { unit, browser } = partitionTestFiles();
  const unitStatus = runTestBatch(unit, { concurrency: concurrency.unit, extraArgs: extraFlags });
  if (unitStatus !== 0) {
    process.exitCode = unitStatus;
    return;
  }
  process.exitCode = runTestBatch(browser, { concurrency: concurrency.browser, extraArgs: extraFlags });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

