import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FORBIDDEN_BRAND_TOKEN } from './oss-purity.mjs';
import { parseSource } from './source-scanner.mjs';

const EXPECTED_REPO_SLUG = `${FORBIDDEN_BRAND_TOKEN}-learning/jev-browser`;
const STALE_REPO_SLUG = 'tontoko/jev-browser';
const TARBALL_VERSION_RE = /tontoko-jev-browser-(\d+\.\d+\.\d+)\.tgz/g;
const INTERNAL_BROWSER_METHODS = new Set(['recordScreenDenied']);

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  if (typeof node.type === 'string') visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (child && typeof child === 'object') walkAst(child, visit);
  }
}

function stringLiteralValue(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

function matchStrictEquality(node, identifierName) {
  if (!node || node.type !== 'BinaryExpression' || node.operator !== '===') return undefined;
  if (node.left?.type === 'Identifier' && node.left.name === identifierName) {
    return stringLiteralValue(node.right);
  }
  if (node.right?.type === 'Identifier' && node.right.name === identifierName) {
    return stringLiteralValue(node.left);
  }
  return undefined;
}

function matchWordIndexEquality(node, arrayName, indexValue) {
  if (!node || node.type !== 'BinaryExpression' || node.operator !== '===') return undefined;
  const checkMember = member =>
    member?.type === 'MemberExpression' &&
    member.computed &&
    member.object?.type === 'Identifier' &&
    member.object.name === arrayName &&
    member.property?.type === 'Literal' &&
    member.property.value === indexValue;
  if (checkMember(node.left)) return stringLiteralValue(node.right);
  if (checkMember(node.right)) return stringLiteralValue(node.left);
  return undefined;
}

export function extractPublicJevBrowserMethods(browserSource, file = 'src/browser.ts') {
  const { program } = parseSource(file, browserSource);
  const methods = [];
  walkAst(program, node => {
    if (node.type !== 'ClassDeclaration' || node.id?.name !== 'JevBrowser') return;
    for (const member of node.body?.body ?? []) {
      if (member.type !== 'MethodDefinition') continue;
      if (member.kind !== 'method' || member.static || member.computed) continue;
      if (member.accessibility === 'private' || member.accessibility === 'protected') continue;
      if (member.key?.type !== 'Identifier') continue;
      if (INTERNAL_BROWSER_METHODS.has(member.key.name)) continue;
      methods.push(member.key.name);
    }
  });
  return [...new Set(methods)].sort();
}

export function extractCliSubcommands(cliSource, file = 'src/cli.ts') {
  const { program } = parseSource(file, cliSource);
  const subcommands = new Set();
  walkAst(program, node => {
    if (node.type === 'LogicalExpression' && node.operator === '&&') {
      const cmd = matchStrictEquality(node.left, 'name');
      const sub = matchWordIndexEquality(node.right, 'words', 0);
      if (cmd && sub) {
        subcommands.add(`${cmd} ${sub}`);
        return;
      }
    }
    if (node.type === 'IfStatement') {
      const direct = matchStrictEquality(node.test, 'name');
      if (direct) subcommands.add(direct);
    }
  });
  return [...subcommands].sort();
}

function checkRepoMetadata(pkg, expectedRepoSlug, violations) {
  const expectedHost = `github.com/${expectedRepoSlug}`;
  const staleHost = `github.com/${STALE_REPO_SLUG}`;
  const fields = [
    ['package.json repository.url', pkg.repository?.url],
    ['package.json homepage', pkg.homepage],
    ['package.json bugs.url', pkg.bugs?.url],
  ];
  for (const [label, value] of fields) {
    if (typeof value !== 'string' || !value.includes(expectedHost)) {
      violations.push(`${label} must reference ${expectedHost}`);
    }
    if (typeof value === 'string' && value.includes(staleHost)) {
      violations.push(`${label} must not reference stale ${staleHost}`);
    }
  }
}

function checkReadmeParity(label, text, version, expectedRepoSlug, violations) {
  const expectedTarball = `tontoko-jev-browser-${version}.tgz`;
  const expectedHost = `github.com/${expectedRepoSlug}`;
  const staleHost = `github.com/${STALE_REPO_SLUG}`;
  if (!text.includes(expectedHost)) {
    violations.push(`${label} must reference ${expectedHost}`);
  }
  if (text.includes(staleHost)) {
    violations.push(`${label} must not reference stale ${staleHost}`);
  }
  if (!text.includes(expectedTarball)) {
    violations.push(`${label} must reference current tarball ${expectedTarball}`);
  }
  for (const match of text.matchAll(TARBALL_VERSION_RE)) {
    if (match[1] !== version) {
      violations.push(`${label} contains stale tarball version ${match[0]} (expected ${expectedTarball})`);
    }
  }
}

export function extractNonRootExportSubpaths(pkg) {
  const pkgName = typeof pkg?.name === 'string' ? pkg.name : '';
  const exportsMap = pkg?.exports && typeof pkg.exports === 'object' ? pkg.exports : {};
  if (!pkgName) return [];
  const specifiers = [];
  for (const key of Object.keys(exportsMap)) {
    if (key === '.' || !key.startsWith('./')) continue;
    const subpath = key.slice(2);
    if (!subpath) continue;
    specifiers.push(`${pkgName}/${subpath}`);
  }
  return specifiers.sort();
}

function checkExportSubpathParity(pkg, docs, violations) {
  for (const specifier of extractNonRootExportSubpaths(pkg)) {
    for (const [label, text] of docs) {
      if (!text.includes(specifier)) {
        violations.push(`${label} must document exported subpath '${specifier}' from package.json`);
      }
    }
  }
}

export function checkDocsAndCliParity({
  pkg,
  readme,
  readmeJa,
  skillMd,
  docsApi,
  cliHelp,
  capabilityNames,
  cliSubcommands,
  browserMethods,
  expectedRepoSlug = EXPECTED_REPO_SLUG,
}) {
  const violations = [];
  const version = String(pkg.version ?? '');

  checkRepoMetadata(pkg, expectedRepoSlug, violations);
  checkReadmeParity('README.md', readme, version, expectedRepoSlug, violations);
  checkReadmeParity('README.ja.md', readmeJa, version, expectedRepoSlug, violations);

  if (!/exit status.*`3`/i.test(readme) && !/exit.*3.*healed/i.test(readme)) {
    violations.push('README.md must document exit code 3 for self-healed runs');
  }
  if (!/exit 3\b/i.test(skillMd)) {
    violations.push('skills/jev-browser/SKILL.md must document exit code 3 for self-healed runs');
  }

  for (const capability of capabilityNames) {
    if (!cliHelp.includes(capability)) {
      violations.push(`CLI --help must list capability '${capability}' from src/capabilities.ts`);
    }
  }
  for (const subcommand of cliSubcommands) {
    if (!cliHelp.includes(subcommand)) {
      violations.push(`CLI --help must document top-level subcommand '${subcommand}'`);
    }
  }

  for (const method of browserMethods) {
    if (!docsApi.includes(`\`${method}(`) && !docsApi.includes(`\`${method}\``)) {
      violations.push(`docs/api.md must document public JevBrowser method '${method}'`);
    }
  }
  if (!docsApi.includes('--caps webmcp')) {
    violations.push("docs/api.md must document '--caps webmcp'");
  }

  checkExportSubpathParity(
    pkg,
    [
      ['README.md', readme],
      ['README.ja.md', readmeJa],
      ['docs/api.md', docsApi],
    ],
    violations,
  );

  return violations;
}

export function loadRepoDocsCliSnapshot(repoRoot, capabilityNames) {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const readme = readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  const readmeJa = readFileSync(path.join(repoRoot, 'README.ja.md'), 'utf8');
  const skillMd = readFileSync(path.join(repoRoot, 'skills/jev-browser/SKILL.md'), 'utf8');
  const docsApi = readFileSync(path.join(repoRoot, 'docs/api.md'), 'utf8');
  const browserSource = readFileSync(path.join(repoRoot, 'src/browser.ts'), 'utf8');
  const cliSource = readFileSync(path.join(repoRoot, 'src/cli.ts'), 'utf8');
  const cliHelp = execFileSync(process.execPath, [path.join(repoRoot, 'dist/cli.js'), '--help'], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
  });
  return {
    pkg,
    readme,
    readmeJa,
    skillMd,
    docsApi,
    cliHelp,
    capabilityNames,
    cliSubcommands: extractCliSubcommands(cliSource),
    browserMethods: extractPublicJevBrowserMethods(browserSource),
  };
}

export function runDocsCliParitySelfChecks(validSnapshot) {
  const staleVersion = checkDocsAndCliParity({
    ...validSnapshot,
    readme: validSnapshot.readme.replace(
      `tontoko-jev-browser-${validSnapshot.pkg.version}.tgz`,
      'tontoko-jev-browser-0.16.0.tgz',
    ),
  });
  assert.ok(staleVersion.length > 0, 'mutation check: must reject stale tarball version in README.md');

  const staleRepo = checkDocsAndCliParity({
    ...validSnapshot,
    pkg: {
      ...validSnapshot.pkg,
      homepage: 'https://github.com/tontoko/jev-browser#readme',
    },
  });
  assert.ok(staleRepo.length > 0, 'mutation check: must reject stale repository URL in package.json');

  const missingCap = checkDocsAndCliParity({
    ...validSnapshot,
    cliHelp: validSnapshot.cliHelp.replaceAll('webmcp', 'omitted_cap'),
  });
  assert.ok(missingCap.length > 0, 'mutation check: must reject missing capability in CLI --help');

  const missingSubcommand = checkDocsAndCliParity({
    ...validSnapshot,
    cliHelp: validSnapshot.cliHelp.replaceAll('export-playwright', 'omitted-cmd'),
  });
  assert.ok(missingSubcommand.length > 0, 'mutation check: must reject missing subcommand in CLI --help');

  const missingMethod = checkDocsAndCliParity({
    ...validSnapshot,
    docsApi: validSnapshot.docsApi.replaceAll('screenJudge', 'omittedMethod'),
  });
  assert.ok(missingMethod.length > 0, 'mutation check: must reject undocumented JevBrowser method in docs/api.md');

  const exportSubpaths = extractNonRootExportSubpaths(validSnapshot.pkg);
  assert.ok(exportSubpaths.length > 0, 'mutation check: package.json must expose non-root subpaths');
  for (const specifier of exportSubpaths) {
    for (const [field, label] of [
      ['readme', 'README.md'],
      ['readmeJa', 'README.ja.md'],
      ['docsApi', 'docs/api.md'],
    ]) {
      const missingSubpath = checkDocsAndCliParity({
        ...validSnapshot,
        [field]: validSnapshot[field].replaceAll(specifier, '@omitted/subpath'),
      });
      assert.ok(
        missingSubpath.length > 0,
        `mutation check: must reject missing exported subpath '${specifier}' in ${label}`,
      );
    }
  }
}
