import { builtinModules } from 'node:module';
import {
  buildLineStarts,
  lineNumberAt,
  memberPropertyName,
  parseSource,
  transitiveClosure,
  walkAst,
} from './source-scanner.mjs';

export const PURE_LEAF_AND_LAB_MODULES = [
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

export function checkWorkersBoundary(importGraph, allowlist = new Set()) {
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

export function checkDomBundlePurity(importGraph, allowlist = new Set()) {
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

export function checkLayerBoundaries(importGraph, leafModules = PURE_LEAF_AND_LAB_MODULES) {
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

export const REDACTION_REQUIRED_CALLERS = [
  'src/cli.ts',
  'src/report.ts',
  'src/trajectory.ts',
  'src/mcp.ts',
  'src/node-stores.ts',
  'src/sqlite-store.ts',
  'src/cache-key.ts',
];

export function checkRedactionWiring(importGraph, requiredCallers = REDACTION_REQUIRED_CALLERS) {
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

export function checkPackageFilesPolicy(files) {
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

export function checkCommandContracts(schemas, descriptions) {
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

const FORBIDDEN_RAW_DOM_METHODS = new Set(['closest', 'contains', 'querySelector', 'querySelectorAll']);
const FORBIDDEN_RAW_DOM_PROPERTIES = new Set([
  'parentElement',
  'parentNode',
  'childNodes',
  'children',
  'shadowRoot',
  'assignedSlot',
  'assignedElements',
  'assignedNodes',
]);

/**
 * Flags direct non-composed DOM tree-boundary calls/properties in src/dom.ts.
 * All open ShadowRoot / <slot> traversal must live in src/dom-composed.ts.
 */
export function checkDomComposedTreeUsage(file, source) {
  const parsed = parseSource(file, source);
  const lineStarts = buildLineStarts(source);
  const violations = [];
  walkAst(parsed.program, node => {
    if (node.type === 'CallExpression') {
      const callee = node.callee?.type === 'ChainExpression' ? node.callee.expression : node.callee;
      const prop = memberPropertyName(callee);
      if (prop && FORBIDDEN_RAW_DOM_METHODS.has(prop)) {
        violations.push(
          `${file}:${lineNumberAt(lineStarts, node.start)} raw DOM tree call .${prop}() must use src/dom-composed.ts`,
        );
      }
      return;
    }
    if (node.type === 'MemberExpression') {
      const prop = memberPropertyName(node);
      if (prop && FORBIDDEN_RAW_DOM_PROPERTIES.has(prop)) {
        violations.push(
          `${file}:${lineNumberAt(lineStarts, node.start)} raw DOM tree property .${prop} must use src/dom-composed.ts`,
        );
        return;
      }
      if (prop === 'forms' && node.object?.type === 'Identifier' && node.object.name === 'document') {
        violations.push(
          `${file}:${lineNumberAt(lineStarts, node.start)} raw document.forms access must use composedFormId from src/dom-composed.ts`,
        );
      }
    }
  });
  return violations;
}
