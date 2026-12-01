import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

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

/**
 * Lexes JS/TS source into comment tokens and code-only text (with comments and
 * string/template/regex literals masked to spaces while preserving line numbers).
 */
export function scanSource(source) {
  const comments = [];
  const codeChars = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let prevNonSpace = '';

  const pushSpace = ch => {
    codeChars.push(ch === '\n' ? '\n' : ' ');
    if (ch === '\n') line += 1;
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      const startLine = line;
      while (i < len && source[i] !== '\n') {
        codeChars.push(' ');
        i += 1;
      }
      comments.push({ line: startLine, text: source.slice(start, i) });
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      const startLine = line;
      pushSpace(source[i++]);
      pushSpace(source[i++]);
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        pushSpace(source[i++]);
      }
      if (i < len) {
        pushSpace(source[i++]);
        pushSpace(source[i++]);
      }
      comments.push({ line: startLine, text: source.slice(start, i) });
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      pushSpace(source[i++]);
      while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
          pushSpace(source[i++]);
          pushSpace(source[i++]);
          continue;
        }
        pushSpace(source[i++]);
        if (c === quote) break;
      }
      prevNonSpace = quote;
      continue;
    }

    if (ch === '`') {
      pushSpace(source[i++]);
      let depth = 0;
      while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
          pushSpace(source[i++]);
          pushSpace(source[i++]);
          continue;
        }
        if (c === '$' && source[i + 1] === '{') {
          depth += 1;
          pushSpace(source[i++]);
          pushSpace(source[i++]);
          continue;
        }
        if (depth > 0 && c === '}') {
          depth -= 1;
          pushSpace(source[i++]);
          continue;
        }
        if (depth === 0 && c === '`') {
          pushSpace(source[i++]);
          break;
        }
        pushSpace(source[i++]);
      }
      prevNonSpace = '`';
      continue;
    }

    if (ch === '/' && next !== '/' && next !== '*' && /[\s(=,:;!&|?{[\n+\-*%^~<>]/.test(prevNonSpace || '(')) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < len && source[j] !== '\n') {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        else if (source[j] === '/' && !inClass) {
          closed = true;
          j += 1;
          while (j < len && /[a-z]/i.test(source[j])) j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        while (i < j) pushSpace(source[i++]);
        prevNonSpace = '/';
        continue;
      }
    }

    codeChars.push(ch);
    if (ch === '\n') line += 1;
    else if (!/\s/.test(ch)) prevNonSpace = ch;
    i += 1;
  }

  return { comments, codeOnly: codeChars.join('') };
}

export function findLintSuppressions(file, source) {
  const { comments } = scanSource(source);
  const hits = [];
  for (const comment of comments) {
    if (SUPPRESSION_DIRECTIVE_RE.test(comment.text)) {
      hits.push({ file, line: comment.line, text: comment.text.trim().split('\n')[0] });
    }
  }
  return hits;
}

export function findTypeEscapes(file, source) {
  const { codeOnly } = scanSource(source);
  const hits = [];
  const lines = codeOnly.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const match = line.match(/\bas\s+any\b|:\s*any\b|<any>/);
    if (match) {
      hits.push({ file, line: idx + 1, match: match[0] });
    }
  }
  return hits;
}

export function findDebugConsole(file, source) {
  const { codeOnly } = scanSource(source);
  const hits = [];
  const lines = codeOnly.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const match = line.match(/\bconsole\.(?:log|debug)\s*\(|\bdebugger\b/);
    if (match) {
      hits.push({ file, line: idx + 1, match: match[0] });
    }
  }
  return hits;
}

function stripCommentsOnly(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function parseModuleImports(file, source) {
  const clean = stripCommentsOnly(source);
  const staticRuntime = new Set();
  const dynamicRuntime = new Set();
  const typeOnly = new Set();

  const resolveSpec = spec => {
    if (!spec.startsWith('.')) return spec;
    return path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)).replace(/\.js$/, '.ts');
  };

  for (const m of clean.matchAll(/^\s*(?:import|export)\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/gm)) {
    const isTopType = Boolean(m[1]);
    const clause = m[2].trim();
    const spec = resolveSpec(m[3]);
    let allNamedType = false;
    if (!isTopType && clause.startsWith('{') && clause.endsWith('}')) {
      const items = clause.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean);
      allNamedType = items.length > 0 && items.every(item => /^type\s+/.test(item));
    }
    if (isTopType || allNamedType) typeOnly.add(spec);
    else staticRuntime.add(spec);
  }

  for (const m of clean.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) {
    staticRuntime.add(resolveSpec(m[1]));
  }

  for (const m of clean.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    dynamicRuntime.add(resolveSpec(m[1]));
  }

  return {
    staticRuntime: [...staticRuntime].sort(),
    dynamicRuntime: [...dynamicRuntime].sort(),
    runtime: [...new Set([...staticRuntime, ...dynamicRuntime])].sort(),
    typeOnly: [...typeOnly].sort(),
    all: [...new Set([...staticRuntime, ...dynamicRuntime, ...typeOnly])].sort(),
  };
}

export function buildImportGraph(files, readFile) {
  const staticRuntime = new Map();
  const runtime = new Map();
  const all = new Map();
  for (const file of files) {
    const parsed = parseModuleImports(file, readFile(file));
    staticRuntime.set(file, parsed.staticRuntime);
    runtime.set(file, parsed.runtime);
    all.set(file, parsed.all);
  }
  return { staticRuntime, runtime, all };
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
