import assert from 'node:assert/strict';
import { buildImportGraph, transitiveClosure } from './source-scanner.mjs';

const STATEWALK_DEP_RE = /(?:^|\/)statewalk$/;
const STATEWALK_IMPORT_RE = /^statewalk(?:\/|$)|\/statewalk(?:\/|$)/;
const PLAYWRIGHT_TEST_RE = /^(?:@playwright\/test|playwright\/test)(?:\/|$)/;

const TRACE_ISOLATED_ENTRIES = ['src/index.ts', 'src/workers.ts', 'src/dom.ts'];
const REPLAY_ISOLATED_ENTRIES = ['src/workers.ts', 'src/dom.ts'];

function isTraceOrReplayFile(file) {
  return file === 'src/trace.ts' || file.startsWith('src/trace/') || file.startsWith('src/replay/');
}

/**
 * Enforces loose-coupling and isolation invariants for `@tontoko/jev-browser/trace` and `src/replay/`:
 * - Zero `statewalk` dependency in package.json (including `devDependencies`) or `src/` imports.
 * - `src/index.ts`, `src/workers.ts`, and `src/dom.ts` remain isolated from `src/trace*`.
 * - `src/workers.ts` and `src/dom.ts` remain isolated from `src/replay/*`.
 * - Transitive import closure of `src/trace.ts`, `src/trace/*`, and `src/replay/*` never imports `@playwright/test`.
 */
export function checkTraceIsolation(pkg, importGraph, srcFiles) {
  const violations = [];

  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    const deps = pkg[section] ?? {};
    for (const name of Object.keys(deps)) {
      if (STATEWALK_DEP_RE.test(name)) {
        violations.push(`package.json ${section} must not depend on ${name}`);
      }
    }
  }

  for (const [file, deps] of importGraph.all.entries()) {
    for (const dep of deps) {
      if (STATEWALK_IMPORT_RE.test(dep)) {
        violations.push(`${file} must not import statewalk (${dep})`);
      }
    }
  }

  for (const isolated of TRACE_ISOLATED_ENTRIES) {
    if (!importGraph.all.has(isolated)) continue;
    const closure = transitiveClosure(importGraph.all, isolated);
    for (const dep of closure) {
      if (dep === 'src/trace.ts' || dep.startsWith('src/trace/')) {
        violations.push(`${isolated} must remain isolated from ${dep}`);
      }
    }
  }

  for (const isolated of REPLAY_ISOLATED_ENTRIES) {
    if (!importGraph.all.has(isolated)) continue;
    const closure = transitiveClosure(importGraph.all, isolated);
    for (const dep of closure) {
      if (dep.startsWith('src/replay/')) {
        violations.push(`${isolated} must remain isolated from ${dep}`);
      }
    }
  }

  for (const file of srcFiles) {
    if (!isTraceOrReplayFile(file)) continue;
    const closure = transitiveClosure(importGraph.all, file);
    for (const dep of closure) {
      if (PLAYWRIGHT_TEST_RE.test(dep)) {
        violations.push(`${file} transitively imports forbidden test runner ${dep}`);
      }
    }
  }

  return violations;
}

/** Runs mutation self-checks to prove every trace-isolation rule catches synthetic violations. */
export function runTraceIsolationSelfChecks() {
  const emptyGraph = buildImportGraph([], () => '');

  const devDepLeak = checkTraceIsolation({ devDependencies: { statewalk: '^1.0.0' } }, emptyGraph, []);
  assert.ok(devDepLeak.length > 0, 'mutation check: must reject statewalk in devDependencies');

  const scopedDevDepLeak = checkTraceIsolation({ devDependencies: { '@acme/statewalk': '^1.0.0' } }, emptyGraph, []);
  assert.ok(scopedDevDepLeak.length > 0, 'mutation check: must reject scoped statewalk in devDependencies');

  const srcStatewalk = buildImportGraph(
    ['src/trace.ts'],
    () => "import { explore } from 'statewalk'; export const x = explore;",
  );
  assert.ok(
    checkTraceIsolation({}, srcStatewalk, ['src/trace.ts']).length > 0,
    'mutation check: must catch statewalk imports in src/',
  );

  for (const entry of TRACE_ISOLATED_ENTRIES) {
    const traceLeak = buildImportGraph([entry, 'src/helper.ts', 'src/trace/schema.ts'], file => {
      if (file === entry) return "import { h } from './helper.js'; export const e = h;";
      if (file === 'src/helper.ts') return "import { parseTrace } from './trace/schema.js'; export const h = parseTrace;";
      return 'export const parseTrace = () => ({});';
    });
    assert.ok(
      checkTraceIsolation({}, traceLeak, [entry, 'src/helper.ts', 'src/trace/schema.ts']).length > 0,
      `mutation check: must block transitive src/trace/ import from ${entry}`,
    );
  }

  for (const entry of REPLAY_ISOLATED_ENTRIES) {
    const replayLeak = buildImportGraph([entry, 'src/helper.ts', 'src/replay/actor-pool.ts'], file => {
      if (file === entry) return "import { h } from './helper.js'; export const e = h;";
      if (file === 'src/helper.ts') return "import { ActorSessionPool } from './replay/actor-pool.js'; export const h = ActorSessionPool;";
      return 'export class ActorSessionPool {}';
    });
    assert.ok(
      checkTraceIsolation({}, replayLeak, [entry, 'src/helper.ts', 'src/replay/actor-pool.ts']).length > 0,
      `mutation check: must block transitive src/replay/ import from ${entry}`,
    );
  }

  const transitivePlaywrightFromTrace = buildImportGraph(
    ['src/trace/runner.ts', 'src/trace/helper.ts'],
    file =>
      file === 'src/trace/runner.ts'
        ? "import { helper } from './helper.js'; export const run = helper;"
        : "import { expect } from '@playwright/test'; export const helper = expect;",
  );
  assert.ok(
    checkTraceIsolation({}, transitivePlaywrightFromTrace, ['src/trace/runner.ts', 'src/trace/helper.ts']).length > 0,
    'mutation check: must catch transitive @playwright/test import from src/trace/*',
  );

  const transitivePlaywrightFromReplay = buildImportGraph(
    ['src/replay/actor-pool.ts', 'src/replay/helper.ts'],
    file =>
      file === 'src/replay/actor-pool.ts'
        ? "import { helper } from './helper.js'; export const pool = helper;"
        : "import type { TestInfo } from '@playwright/test'; export const helper = (t: TestInfo) => t;",
  );
  assert.ok(
    checkTraceIsolation({}, transitivePlaywrightFromReplay, ['src/replay/actor-pool.ts', 'src/replay/helper.ts']).length > 0,
    'mutation check: must catch transitive @playwright/test import from src/replay/*',
  );
}
