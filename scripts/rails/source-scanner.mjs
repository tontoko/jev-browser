import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';
import {
  createLoaderContext,
  extractStaticString,
  memberPropertyName,
  unwrapExpr,
  walkAst,
} from './loader-analysis.mjs';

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
  const unresolvedOffsets = new Set();
  const loaders = createLoaderContext(parsed.program);

  const resolveSpec = spec => {
    if (!spec.startsWith('.')) return spec;
    return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)).replace(/\.js$/, '.ts');
  };

  const recordUnresolved = (node, kind, expression) => {
    if (unresolvedOffsets.has(node.start)) return;
    unresolvedOffsets.add(node.start);
    unresolvedDynamic.push({
      file,
      line: lineNumberAt(lineStarts, node.start),
      kind,
      expression,
    });
  };

  const recordDynamicArg = (arg, callNode, kind) => {
    const lit = extractStaticString(arg, loaders.stringConstants);
    if (lit !== undefined) {
      dynamicRuntime.add(resolveSpec(lit));
      return;
    }
    recordUnresolved(callNode, kind, arg ? source.slice(arg.start, arg.end).trim() : '<missing>');
  };

  const firstApplyArg = argsNode => {
    const unwrapped = unwrapExpr(argsNode, { unwrapSequence: true });
    if (unwrapped?.type === 'ArrayExpression') return unwrapped.elements[0];
    return undefined;
  };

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
        const lit = extractStaticString(ref.expression, loaders.stringConstants);
        if (lit !== undefined) {
          if (node.importKind === 'type') typeOnly.add(resolveSpec(lit));
          else staticRuntime.add(resolveSpec(lit));
        }
      }
      return;
    }

    if (node.type === 'TSImportType') {
      const argNode =
        node.source ?? (node.argument?.type === 'TSLiteralType' ? node.argument.literal : node.argument);
      const lit = extractStaticString(argNode, loaders.stringConstants);
      if (lit !== undefined && lit.length > 0) {
        typeOnly.add(resolveSpec(lit));
      }
      return;
    }

    if (node.type === 'ImportExpression') {
      recordDynamicArg(node.source, node, 'import()');
      return;
    }

    if (node.type === 'NewExpression') {
      const callee = unwrapExpr(node.callee, { unwrapSequence: true });
      if (!callee) return;
      if (loaders.isFunctionCtorExpr(callee)) {
        recordUnresolved(node, 'new Function()', source.slice(node.start, node.end).trim());
        return;
      }
      if (loaders.isDynamicGlobalLookupExpr(callee) || loaders.isDynamicProcessLookupExpr(callee)) {
        recordUnresolved(node, 'new dynamic()', source.slice(node.start, node.end).trim());
      }
      return;
    }

    if (node.type === 'MemberExpression' && node.computed && loaders.isProcessExpr(node.object)) {
      if (extractStaticString(node.property, loaders.stringConstants) === undefined) {
        recordUnresolved(node, 'process[dynamic]', source.slice(node.start, node.end).trim());
      }
      return;
    }

    if (node.type === 'CallExpression') {
      const callee = unwrapExpr(node.callee, { unwrapSequence: true });
      if (!callee) return;

      if (callee.type === 'Identifier' && callee.name === 'require') {
        recordDynamicArg(node.arguments[0], node, 'require()');
        return;
      }

      if (loaders.isCreateRequireInstanceExpr(callee)) {
        recordDynamicArg(node.arguments[0], node, 'createRequire()');
        return;
      }

      if (loaders.isCreateRequireResolveExpr(callee)) {
        recordDynamicArg(node.arguments[0], node, 'createRequire().resolve()');
        return;
      }

      if (loaders.isGetBuiltinModuleExpr(callee)) {
        recordDynamicArg(node.arguments[0], node, 'process.getBuiltinModule()');
        return;
      }

      if (loaders.isEvalExpr(callee)) {
        recordUnresolved(node, 'eval()', source.slice(node.start, node.end).trim());
        return;
      }

      if (loaders.isFunctionCtorExpr(callee)) {
        recordUnresolved(node, 'Function()', source.slice(node.start, node.end).trim());
        return;
      }

      if (loaders.isDynamicProcessLookupExpr(node)) {
        recordUnresolved(node, 'Reflect.get(process, dynamic)', source.slice(node.start, node.end).trim());
        return;
      }

      if (loaders.isDynamicProcessLookupExpr(callee) || loaders.isDynamicGlobalLookupExpr(callee)) {
        recordUnresolved(node, 'dynamicLoader()', source.slice(node.start, node.end).trim());
        return;
      }

      if (callee.type === 'MemberExpression') {
        const prop = memberPropertyName(callee, loaders.stringConstants);
        const obj = unwrapExpr(callee.object, { unwrapSequence: true });

        if (prop === 'apply' && obj?.type === 'Identifier' && obj.name === 'Reflect') {
          const target = unwrapExpr(node.arguments[0], { unwrapSequence: true });
          if (
            loaders.isEvalExpr(target) ||
            loaders.isFunctionCtorExpr(target) ||
            loaders.isGetBuiltinModuleExpr(target) ||
            loaders.isCreateRequireInstanceExpr(target) ||
            loaders.isCreateRequireResolveExpr(target) ||
            loaders.isDynamicProcessLookupExpr(target) ||
            loaders.isDynamicGlobalLookupExpr(target)
          ) {
            recordUnresolved(node, 'Reflect.apply()', source.slice(node.start, node.end).trim());
          }
          return;
        }

        if (prop === 'call' || prop === 'apply' || prop === 'bind') {
          const arg = prop === 'call' ? node.arguments[1] : prop === 'apply' ? firstApplyArg(node.arguments[1]) : undefined;
          if (loaders.isEvalExpr(obj)) {
            recordUnresolved(node, 'eval()', source.slice(node.start, node.end).trim());
          } else if (loaders.isFunctionCtorExpr(obj)) {
            recordUnresolved(node, 'Function()', source.slice(node.start, node.end).trim());
          } else if (loaders.isGetBuiltinModuleExpr(obj)) {
            if (prop === 'bind') recordUnresolved(node, 'process.getBuiltinModule().bind()', source.slice(node.start, node.end).trim());
            else recordDynamicArg(arg, node, 'process.getBuiltinModule()');
          } else if (loaders.isCreateRequireInstanceExpr(obj)) {
            if (prop === 'bind') recordUnresolved(node, 'createRequire().bind()', source.slice(node.start, node.end).trim());
            else recordDynamicArg(arg, node, 'createRequire()');
          } else if (loaders.isCreateRequireResolveExpr(obj)) {
            if (prop === 'bind') recordUnresolved(node, 'createRequire().resolve.bind()', source.slice(node.start, node.end).trim());
            else recordDynamicArg(arg, node, 'createRequire().resolve()');
          }
          return;
        }

        if (callee.computed && loaders.isDynamicGlobalLookupExpr(obj)) {
          if (extractStaticString(callee.property, loaders.stringConstants) === undefined) {
            recordUnresolved(node, 'globalThis[dynamic][dynamic]()', source.slice(node.start, node.end).trim());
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
