import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const { devDependencies } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const tscBin = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');

function run(directory, baseEnv, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: directory,
      env: baseEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Installed typecheck timed out: ${args.slice(1).join(' ')}\n${stdout.slice(-4000)}\n${stderr.slice(-4000)}`));
    }, 120_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`Installed typecheck failed (${code})\n${stdout}\n${stderr}`));
      else resolve({ stdout, stderr });
    });
  });
}

const CONSUMER_FIXTURE = `import type { Locator, Page } from 'playwright-core';
import {
  JevBrowser,
  JevDecisionEngine,
  OpenAIDecisionEngine,
  createDecisionEngine,
  type DecisionChoiceQuestion,
  type DecisionEngine,
  type DecisionFetch,
  type DecisionJson,
  type DecisionRequest,
  type DecisionResult,
  type DecisionState,
  type DecisionUsage,
  type JevOptions,
  type OpenAIDecisionOptions,
} from '@tontoko/jev-browser';
import { createMcpServer, type ToolProfile } from '@tontoko/jev-browser/mcp';
import { semanticMatchers, type SemanticMatcherOptions } from '@tontoko/jev-browser/playwright';
import {
  ActorSessionPool,
  DEFAULT_ACTOR_ID,
  DEFAULT_MAX_TRACE_STEPS,
  TraceFaultScope,
  createFaultScope,
  diffStates,
  faultLookupKey,
  formatTraceFailure,
  normalizeTraceFaults,
  parseTrace,
  replayTrace,
  sanitizeFailure,
  sanitizeUrl,
  type ActorBrowserOptions,
  type ActorSession,
  type ActorSessionPoolMode,
  type ActorSessionPoolOptions,
  type CompletedTraceStep,
  type FaultCleanupError,
  type FaultCleanupResult,
  type FaultScope,
  type FixedMapActorPoolOptions,
  type IsolatedContextActorPoolOptions,
  type JsonArray,
  type JsonObject,
  type JsonPrimitive,
  type JsonValue,
  type NativeRouteInstallCommand,
  type ParseTraceOptions,
  type RouteHandler,
  type RouteUrlMatcher,
  type SharedContextActorPoolOptions,
  type SinglePageActorPoolOptions,
  type Trace,
  type TraceActionContext,
  type TraceActionHandler,
  type TraceActorResolver,
  type TraceEnvironmentContext,
  type TraceEnvironmentHandler,
  type TraceFailurePhase,
  type TraceFault,
  type TraceFaultCleanup,
  type TraceFaultContext,
  type TraceFaultHandler,
  type TraceFaultItem,
  type TraceFieldDiff,
  type TraceFieldDiffReason,
  type TraceOracleContext,
  type TraceOracleVerdict,
  type TraceReplayAdapter,
  type TraceReplayFailed,
  type TraceReplayFailure,
  type TraceReplayOptions,
  type TraceReplayResult,
  type TraceReplaySuccess,
  type TraceSetupContext,
  type TraceStep,
  type TraceStepKind,
} from '@tontoko/jev-browser/trace';
import {
  attachBrowserRunPage,
  launchBrowserRun,
  type BrowserRunOptions,
  type BrowserRunSession,
  type DecisionRequest as WorkerDecisionRequest,
  type DecisionResult as WorkerDecisionResult,
} from '@tontoko/jev-browser/workers';

type IsAny<T> = 0 extends 1 & T ? true : false;
type AssertNotAny<T> = IsAny<T> extends true ? never : true;

export const stateNotAny: AssertNotAny<DecisionRequest['state']> = true;
export const questionsNotAny: AssertNotAny<DecisionRequest['questions']> = true;
export const usageNotAny: AssertNotAny<NonNullable<DecisionResult['usage']>> = true;
export const fetchNotAny: AssertNotAny<NonNullable<JevOptions['fetch']>> = true;
export const workerStateNotAny: AssertNotAny<WorkerDecisionRequest['state']> = true;
export const workerUsageNotAny: AssertNotAny<NonNullable<WorkerDecisionResult['usage']>> = true;
export const traceNotAny: AssertNotAny<Trace> = true;
export const traceReplayResultNotAny: AssertNotAny<TraceReplayResult> = true;
export const traceReplayOptionsNotAny: AssertNotAny<TraceReplayOptions> = true;
export const actorSessionPoolOptionsNotAny: AssertNotAny<ActorSessionPoolOptions> = true;
export const faultScopeNotAny: AssertNotAny<FaultScope> = true;
export const traceReplayFailureNotAny: AssertNotAny<TraceReplayFailure> = true;

const customFetch: DecisionFetch = async (input: string, init?: RequestInit): Promise<Response> =>
  globalThis.fetch(input, init);

const entry: DecisionState = { ok: true, items: [1, 'two', null] satisfies DecisionJson[] };
const question: DecisionChoiceQuestion = {
  type: 'choice',
  instructions: 'Pick one',
  criteria: { a: entry, b: 'fallback', c: null },
};
const request: DecisionRequest = { state: entry, questions: { action: question } };
const usage: DecisionUsage = { input_tokens: 12, output_tokens: 4 };
const result: DecisionResult = { answers: { action: { choice: 'a', confidence: 0.9 } }, usage };

const jevOptionsWithGlobalFetch: JevOptions = { provider: 'openai', baseURL: 'http://127.0.0.1:8080/v1', model: 'test', fetch: globalThis.fetch };
const jevOptionsWithCustomFetch: JevOptions = { provider: 'jev', apiKey: 'test', fetch: customFetch };
const openAiOptionsWithGlobalFetch: OpenAIDecisionOptions = { baseURL: 'http://127.0.0.1:8080/v1', model: 'test', fetch: globalThis.fetch };
const openAiOptionsWithCustomFetch: OpenAIDecisionOptions = { baseURL: 'http://127.0.0.1:8080/v1', model: 'test', fetch: customFetch };

export function exerciseEntrypoints(page: Page, locator: Locator, binding: unknown): {
  engineA: DecisionEngine;
  engineB: DecisionEngine;
  engineC: DecisionEngine;
  mcpProfile: ToolProfile;
  matcherOpts: SemanticMatcherOptions;
  workerOpts: BrowserRunOptions;
  workerSession: Promise<BrowserRunSession>;
  workerBrowser: JevBrowser;
  request: DecisionRequest;
  result: DecisionResult;
} {
  const engineA = createDecisionEngine(jevOptionsWithGlobalFetch);
  const engineB = new OpenAIDecisionEngine(openAiOptionsWithGlobalFetch);
  const engineC = new JevDecisionEngine(jevOptionsWithCustomFetch);
  void new OpenAIDecisionEngine(openAiOptionsWithCustomFetch);
  const browser = new JevBrowser({ page, engine: engineA });
  const mcpProfile: ToolProfile = 'compact';
  void createMcpServer(browser, { toolProfile: mcpProfile });
  const matcherOpts: SemanticMatcherOptions = { property: 'text' };
  const matchers = semanticMatchers(browser);
  void matchers.toSemanticallyMatch(locator, 'Saved', matcherOpts);
  const workerOpts: BrowserRunOptions = { keepAlive: 60_000, engine: engineB };
  const workerSession = launchBrowserRun(binding, workerOpts);
  const workerBrowser = attachBrowserRunPage(page, { engine: engineC });
  const poolOptions: ActorSessionPoolOptions = { mode: 'single', browser, defaultActorId: DEFAULT_ACTOR_ID };
  const pool = new ActorSessionPool(poolOptions);
  const faultScope: FaultScope = createFaultScope();
  const explicitScope = new TraceFaultScope();
  const parseOpts: ParseTraceOptions = { maxSteps: DEFAULT_MAX_TRACE_STEPS };
  const parsedTrace: Trace = parseTrace({ init: { ok: true }, steps: [] }, parseOpts);
  const replayOpts: TraceReplayOptions = { maxSteps: DEFAULT_MAX_TRACE_STEPS, throwOnFailure: false };
  const traceReplay: Promise<TraceReplayResult> = replayTrace(parsedTrace, { actorPool: pool, actions: {} }, replayOpts);
  const diffs: TraceFieldDiff[] = diffStates({ ok: true }, { ok: false });
  const normalizedFaults: readonly TraceFaultItem[] = normalizeTraceFaults(parsedTrace.fault);
  const firstFaultKey: string | undefined = normalizedFaults[0] ? faultLookupKey(normalizedFaults[0]) : undefined;
  const cleanUrl: string = sanitizeUrl('https://user:pass@example.test/path?token=abc');
  const sampleFailure: TraceReplayFailure = sanitizeFailure({
    phase: 'oracle',
    stepIndex: 0,
    message: 'mismatch',
    diffs,
    completedSteps: [],
  });
  const formatted: string = formatTraceFailure(sampleFailure);
  type AllTraceTypes = [
    ActorBrowserOptions,
    ActorSession,
    ActorSessionPoolMode,
    CompletedTraceStep,
    FaultCleanupError,
    FaultCleanupResult,
    FixedMapActorPoolOptions,
    IsolatedContextActorPoolOptions,
    JsonArray,
    JsonObject,
    JsonPrimitive,
    JsonValue,
    NativeRouteInstallCommand,
    RouteHandler,
    RouteUrlMatcher,
    SharedContextActorPoolOptions,
    SinglePageActorPoolOptions,
    TraceActionContext,
    TraceActionHandler,
    TraceActorResolver,
    TraceEnvironmentContext,
    TraceEnvironmentHandler,
    TraceFailurePhase,
    TraceFault,
    TraceFaultCleanup,
    TraceFaultContext,
    TraceFaultHandler,
    TraceFieldDiffReason,
    TraceOracleContext,
    TraceOracleVerdict,
    TraceReplayAdapter,
    TraceReplayFailed,
    TraceReplaySuccess,
    TraceSetupContext,
    TraceStep,
    TraceStepKind,
  ];
  const _typeCheck: AllTraceTypes | undefined = undefined;
  void [faultScope, explicitScope, traceReplay, firstFaultKey, cleanUrl, formatted, _typeCheck];
  return { engineA, engineB, engineC, mcpProfile, matcherOpts, workerOpts, workerSession, workerBrowser, request, result };
}
`;

export async function checkInstalledTypes(npm, tarball, baseEnv) {
  const directory = await mkdtemp(join(tmpdir(), 'jev-types-consumer-'));
  try {
    await writeFile(join(directory, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
    await run(directory, baseEnv, [
      npm,
      'install',
      '--omit=optional',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      tarball,
      `playwright-core@${devDependencies['playwright-core']}`,
      `@types/node@${devDependencies['@types/node']}`,
    ]);
    await assert.rejects(
      access(join(directory, 'node_modules', '@typesafe-ai', 'sdk')),
      { code: 'ENOENT' },
      '@typesafe-ai/sdk must not be installed under --omit=optional',
    );
    await writeFile(
      join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          lib: ['ES2022', 'DOM', 'DOM.Iterable', 'ESNext.Disposable'],
          strict: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: false,
          noEmit: true,
          types: ['node'],
        },
        include: ['consumer.ts'],
      }, null, 2),
    );
    await writeFile(join(directory, 'consumer.ts'), CONSUMER_FIXTURE);
    await run(directory, baseEnv, [tscBin, '--project', 'tsconfig.json']);
    return { installedTypesOmitOptional: true };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  }
}
