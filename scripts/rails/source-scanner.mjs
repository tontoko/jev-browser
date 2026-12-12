import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';

export const SUPPRESSION_DIRECTIVE_RE =
  /\b(?:biome-ignore(?:-(?:start|end))?|eslint-disable(?:-(?:next-)?line)?|oxlint-disable(?:-(?:next-)?line)?)\b|@ts-(?:ignore|nocheck|expect-error)\b/;

export function trackedFiles(repoRoot, filter = () => true) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8' });
  return out
    .split('\0')
    .filter(Boolean)
    .map(p => p.replaceAll('\\', '/'))
    .filter(filter)
    .sort();
}

export function parseSource(file, source) {
  const parsed = parseSync(file, source, {
    sourceType: file.endsWith('.cjs') ? 'script' : 'module',
  });
  if (parsed.errors.length > 0) {
    const details = parsed.errors.map(e => e.message).join('; ');
    throw new Error(`Failed to parse ${file}: ${details}`);
  }
  return parsed;
}

function buildLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  if (typeof node.type === 'string') {
    visit(node);
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (child && typeof child === 'object') walkAst(child, visit);
  }
}

function unwrapExpr(node) {
  let current = node;
  while (
    current &&
    (current.type === 'ParenthesizedExpression' ||
      current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'ChainExpression')
  ) {
    current = current.expression;
  }
  return current;
}

function extractStaticString(node) {
  const expr = unwrapExpr(node);
  if (!expr) return undefined;
  if (expr.type === 'Literal' && typeof expr.value === 'string') {
    return expr.value;
  }
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
    const quasi = expr.quasis[0];
    return quasi.value.cooked ?? quasi.value.raw;
  }
  return undefined;
}

function memberPropertyName(node) {
  if (!node || node.type !== 'MemberExpression') return undefined;
  if (!node.computed && node.property?.type === 'Identifier') return node.property.name;
  if (node.computed) return extractStaticString(node.property);
  return undefined;
}

function isCreateRequireCall(node) {
  const expr = unwrapExpr(node);
  if (!expr || expr.type !== 'CallExpression') return false;
  const callee = unwrapExpr(expr.callee);
  if (!callee) return false;
  if (callee.type === 'Identifier' && callee.name === 'createRequire') return true;
  return memberPropertyName(callee) === 'createRequire';
}

export function findLintSuppressions(file, source) {
  const parsed = parseSource(file, source);
  const lineStarts = buildLineStarts(source);
  const hits = [];
  for (const comment of parsed.comments) {
    if (SUPPRESSION_DIRECTIVE_RE.test(comment.value)) {
      const raw = source.slice(comment.start, comment.end).trim().split('\n')[0];
      hits.push({ file, line: lineNumberAt(lineStarts, comment.start), text: raw });
    }
  }
  return hits;
}

export function findWaitForTimeoutCalls(file, source) {
  const parsed = parseSource(file, source);
  const lineStarts = buildLineStarts(source);
  const hits = [];
  walkAst(parsed.program, node => {
    if (node.type !== 'CallExpression') return;
    const callee = unwrapExpr(node.callee);
    if (!callee) return;
    const isWaitForTimeout =
      (callee.type === 'Identifier' && callee.name === 'waitForTimeout') ||
      memberPropertyName(callee) === 'waitForTimeout';
    if (isWaitForTimeout) {
      const raw = source.slice(node.start, node.end).trim().split('\n')[0];
      hits.push({ file, line: lineNumberAt(lineStarts, node.start), text: raw });
    }
  });
  return hits;
}

export function hasPrivateClassField(file, source, fieldName) {
  const parsed = parseSource(file, source);
  let found = false;
  walkAst(parsed.program, node => {
    if (found) return;
    if (
      node.type === 'PropertyDefinition' &&
      node.key?.type === 'PrivateIdentifier' &&
      node.key.name === fieldName
    ) {
      found = true;
    }
  });
  return found;
}

export function parseModuleImports(file, source) {
  const parsed = parseSource(file, source);
  const lineStarts = buildLineStarts(source);
  const staticRuntime = new Set();
  const dynamicRuntime = new Set();
  const typeOnly = new Set();
  const unresolvedDynamic = [];
  const createRequireAliases = new Set();

  const resolveSpec = spec => {
    if (!spec.startsWith('.')) return spec;
    return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)).replace(/\.js$/, '.ts');
  };

  const recordDynamicArg = (arg, callNode, kind) => {
    const lit = extractStaticString(arg);
    if (lit !== undefined) {
      dynamicRuntime.add(resolveSpec(lit));
      return;
    }
    unresolvedDynamic.push({
      file,
      line: lineNumberAt(lineStarts, callNode.start),
      kind,
      expression: arg ? source.slice(arg.start, arg.end).trim() : '<missing>',
    });
  };

  // First pass: collect local bindings created by createRequire(...)
  walkAst(parsed.program, node => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && isCreateRequireCall(node.init)) {
      createRequireAliases.add(node.id.name);
    }
  });

  // Second pass: extract static, type-only, dynamic, and indirect runtime imports
  walkAst(parsed.program, node => {
    if (node.type === 'ImportDeclaration') {
      const spec = resolveSpec(node.source.value);
      const isType =
        node.importKind === 'type' ||
        (node.specifiers.length > 0 && node.specifiers.every(s => s.importKind === 'type'));
      if (isType) typeOnly.add(spec);
      else staticRuntime.add(spec);
      return;
    }

    if (node.type === 'ExportNamedDeclaration' && node.source) {
      const spec = resolveSpec(node.source.value);
      const isType =
        node.exportKind === 'type' ||
        (node.specifiers.length > 0 && node.specifiers.every(s => s.exportKind === 'type'));
      if (isType) typeOnly.add(spec);
      else staticRuntime.add(spec);
      return;
    }

    if (node.type === 'ExportAllDeclaration') {
      const spec = resolveSpec(node.source.value);
      if (node.exportKind === 'type') typeOnly.add(spec);
      else staticRuntime.add(spec);
      return;
    }

    if (node.type === 'TSImportEqualsDeclaration') {
      const ref = node.moduleReference;
      if (ref?.type === 'TSExternalModuleReference') {
        const lit = extractStaticString(ref.expression);
        if (lit !== undefined) {
          if (node.importKind === 'type') typeOnly.add(resolveSpec(lit));
          else staticRuntime.add(resolveSpec(lit));
        }
      }
      return;
    }

    if (node.type === 'ImportExpression') {
      recordDynamicArg(node.source, node, 'import()');
      return;
    }

    if (node.type === 'CallExpression') {
      const callee = unwrapExpr(node.callee);
      if (!callee) return;

      if (callee.type === 'Identifier' && callee.name === 'require') {
        recordDynamicArg(node.arguments[0], node, 'require()');
        return;
      }

      if (callee.type === 'Identifier' && createRequireAliases.has(callee.name)) {
        recordDynamicArg(node.arguments[0], node, 'createRequire()');
        return;
      }

      if (isCreateRequireCall(callee)) {
        recordDynamicArg(node.arguments[0], node, 'createRequire()');
        return;
      }

      if (callee.type === 'MemberExpression') {
        const prop = memberPropertyName(callee);
        if (prop === 'getBuiltinModule') {
          recordDynamicArg(node.arguments[0], node, 'process.getBuiltinModule()');
          return;
        }
        if (prop === 'resolve') {
          const obj = unwrapExpr(callee.object);
          if (isCreateRequireCall(obj) || (obj?.type === 'Identifier' && createRequireAliases.has(obj.name))) {
            recordDynamicArg(node.arguments[0], node, 'createRequire().resolve()');
          }
        }
      }
    }
  });

  return {
    staticRuntime: [...staticRuntime].sort(),
    dynamicRuntime: [...dynamicRuntime].sort(),
    runtime: [...new Set([...staticRuntime, ...dynamicRuntime])].sort(),
    typeOnly: [...typeOnly].sort(),
    all: [...new Set([...staticRuntime, ...dynamicRuntime, ...typeOnly])].sort(),
    unresolvedDynamic,
  };
}

export function buildImportGraph(files, readFile) {
  const staticRuntime = new Map();
  const dynamicRuntime = new Map();
  const runtime = new Map();
  const typeOnly = new Map();
  const all = new Map();
  const unresolvedDynamic = new Map();
  for (const file of files) {
    const parsed = parseModuleImports(file, readFile(file));
    staticRuntime.set(file, parsed.staticRuntime);
    dynamicRuntime.set(file, parsed.dynamicRuntime);
    runtime.set(file, parsed.runtime);
    typeOnly.set(file, parsed.typeOnly);
    all.set(file, parsed.all);
    if (parsed.unresolvedDynamic.length > 0) {
      unresolvedDynamic.set(file, parsed.unresolvedDynamic);
    }
  }
  return { staticRuntime, dynamicRuntime, runtime, typeOnly, all, unresolvedDynamic };
}

export function buildRepoImportGraph(repoRoot, files) {
  return buildImportGraph(files, file => readFileSync(path.join(repoRoot, file), 'utf8'));
}

export function findCycles(graph) {
  const color = new Map();
  const stack = [];
  const cycles = [];
  const dfs = u => {
    color.set(u, 1);
    stack.push(u);
    for (const v of graph.get(u) ?? []) {
      if (!graph.has(v)) continue;
      if (color.get(v) === 1) {
        cycles.push([...stack.slice(stack.indexOf(v)), v]);
      } else if (!color.has(v)) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const u of graph.keys()) {
    if (!color.has(u)) dfs(u);
  }
  return cycles;
}

export function transitiveClosure(graph, entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of graph.get(current) ?? []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return seen;
}
