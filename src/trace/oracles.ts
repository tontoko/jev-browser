import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { BrowserError } from '../errors.js';
import { redactSecrets, redactString } from '../redact.js';
import type { OperationContext, RunAssertion } from '../types.js';
import type {
  ExtractOracleCheck,
  NativeAssertOracleCheck,
  OracleCheck,
  OracleExecutionContext,
  OracleOutcome,
  PlaywrightOracleCheck,
  ResolvedTraceActor,
  Trace,
  TraceStep,
  UntilOracleCheck,
} from './types.js';
import { deepEqual } from './validate.js';

const EXPIRED = Symbol('expired');
const DEFAULT_POLL_INTERVALS_MS = [50, 100, 250, 500] as const;

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactString(raw);
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  return error instanceof Error && (error.name === 'AbortError' || (error instanceof BrowserError && error.code === 'CANCELLED'));
}

async function safeObserve(
  observe: ((ctx: OracleExecutionContext) => Promise<unknown> | unknown) | undefined,
  ctx: OracleExecutionContext,
): Promise<unknown> {
  if (!observe) return undefined;
  try {
    return redactSecrets(await observe(ctx));
  } catch (error) {
    return { observationError: errorMessage(error) };
  }
}

async function readNativeAssertObserved(page: Page, assertion: RunAssertion): Promise<unknown> {
  try {
    if (assertion.property === 'url') return page.url();
    if (assertion.property === 'title') return await page.title();
    if (!assertion.target) return undefined;
    const locator = page.locator(assertion.target);
    switch (assertion.property) {
      case 'visible':
        return await locator.isVisible();
      case 'hidden':
        return !(await locator.isVisible());
      case 'enabled':
        return await locator.isEnabled();
      case 'checked':
        return await locator.isChecked();
      case 'text':
        return await locator.textContent();
      case 'value':
        return await locator.inputValue();
      case 'count':
        return await locator.count();
    }
  } catch {
    return undefined;
  }
}

async function runNativeAssertOracle(
  check: NativeAssertOracleCheck,
  ctx: OracleExecutionContext,
  name: string,
  timeoutMs: number,
): Promise<OracleOutcome> {
  if (!ctx.browser) {
    throw new BrowserError('INVALID_ARGUMENT', `Oracle "${name}" ("native-assert") requires a JevBrowser on actor "${ctx.actor}".`);
  }
  const started = performance.now();
  const expected = check.expected !== undefined ? check.expected : (check.assertion.expected ?? true);
  try {
    await ctx.browser.native(
      { command: 'assert', ...check.assertion },
      { signal: ctx.operation.signal, timeoutMs },
    );
    return {
      name,
      kind: 'native-assert',
      actor: ctx.actor,
      passed: true,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      expected: redactSecrets(expected),
    };
  } catch (error) {
    if (isAbortError(error, ctx.operation.signal)) throw error;
    const observed = check.observe
      ? await safeObserve(check.observe, ctx)
      : redactSecrets(await readNativeAssertObserved(ctx.page, check.assertion));
    return {
      name,
      kind: 'native-assert',
      actor: ctx.actor,
      passed: false,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      expected: redactSecrets(expected),
      ...(observed !== undefined ? { observed } : {}),
      message: errorMessage(error),
    };
  }
}

async function runPlaywrightOracle(
  check: PlaywrightOracleCheck,
  ctx: OracleExecutionContext,
  name: string,
): Promise<OracleOutcome> {
  const started = performance.now();
  try {
    await check.assert(ctx);
    return {
      name,
      kind: 'playwright-assert',
      actor: ctx.actor,
      passed: true,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      ...(check.expected !== undefined ? { expected: redactSecrets(check.expected) } : {}),
    };
  } catch (error) {
    if (isAbortError(error, ctx.operation.signal)) throw error;
    const observed = await safeObserve(check.observe, ctx);
    return {
      name,
      kind: 'playwright-assert',
      actor: ctx.actor,
      passed: false,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      ...(check.expected !== undefined ? { expected: redactSecrets(check.expected) } : {}),
      ...(observed !== undefined ? { observed } : {}),
      message: errorMessage(error),
    };
  }
}

async function runUntilOracle(
  check: UntilOracleCheck,
  ctx: OracleExecutionContext,
  name: string,
  defaultTimeoutMs: number,
): Promise<OracleOutcome> {
  const started = performance.now();
  const budgetMs = Math.max(1, Math.min(check.timeoutMs ?? defaultTimeoutMs, ctx.operation.timeoutMs));
  const deadline = performance.now() + budgetMs;

  let lastError: string | undefined;
  for (let attempt = 0; ; attempt += 1) {
    ctx.operation.signal.throwIfAborted();
    if (attempt > 0) {
      const interval = check.intervalMs ?? DEFAULT_POLL_INTERVALS_MS[attempt - 1] ?? 500;
      const remainingBeforeWait = deadline - performance.now();
      if (remainingBeforeWait <= 0) break;
      await delay(Math.min(interval, remainingBeforeWait), undefined, { signal: ctx.operation.signal });
    }
    const remaining = Math.max(0, deadline - performance.now());
    if (remaining <= 0 && attempt > 0) break;

    const race = new AbortController();
    const combinedSignal = AbortSignal.any([ctx.operation.signal, race.signal]);
    const op: OperationContext = {
      signal: combinedSignal,
      timeoutMs: Math.max(1, Math.round(remaining)),
    };
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => check.check(ctx.page, op)),
        delay(Math.max(1, remaining), EXPIRED, { signal: combinedSignal }),
      ]);
      if (outcome === EXPIRED) break;
      if (outcome === true) {
        return {
          name,
          kind: 'until',
          actor: ctx.actor,
          passed: true,
          durationMs: Math.max(0, Math.round(performance.now() - started)),
          ...(check.expected !== undefined ? { expected: redactSecrets(check.expected) } : {}),
        };
      }
      lastError = undefined;
    } catch (error) {
      if (isAbortError(error, ctx.operation.signal)) throw error;
      lastError = errorMessage(error);
    } finally {
      race.abort();
    }
  }

  const observed = await safeObserve(check.observe, ctx);
  return {
    name,
    kind: 'until',
    actor: ctx.actor,
    passed: false,
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    ...(check.expected !== undefined ? { expected: redactSecrets(check.expected) } : {}),
    ...(observed !== undefined ? { observed } : {}),
    message: lastError
      ? `Until oracle "${name}" failed after ${budgetMs}ms: ${lastError}`
      : `Until oracle "${name}" did not return true within ${budgetMs}ms.`,
  };
}

async function runExtractOracle(
  check: ExtractOracleCheck,
  ctx: OracleExecutionContext,
  name: string,
  timeoutMs: number,
): Promise<OracleOutcome> {
  if (!ctx.browser) {
    throw new BrowserError('INVALID_ARGUMENT', `Oracle "${name}" ("extract") requires a JevBrowser on actor "${ctx.actor}".`);
  }
  const started = performance.now();
  try {
    const result = await ctx.browser.extract(check.instruction, check.schema, {
      ...check.options,
      signal: ctx.operation.signal,
      timeoutMs: Math.min(check.options?.timeoutMs ?? timeoutMs, timeoutMs),
    });
    const observed = result.data;
    const comparison = check.compare ? check.compare(observed, check.expected) : deepEqual(observed, check.expected);
    const passed = typeof comparison === 'boolean' ? comparison : comparison.pass === true;
    const customMessage = typeof comparison === 'object' && comparison !== null ? comparison.message : undefined;
    return {
      name,
      kind: 'extract',
      actor: ctx.actor,
      passed,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      expected: redactSecrets(check.expected),
      observed: redactSecrets(observed),
      ...(passed
        ? {}
        : {
            message: redactString(
              customMessage ??
                `Extracted state did not match expected model state for "${name}".`,
            ),
          }),
    };
  } catch (error) {
    if (isAbortError(error, ctx.operation.signal)) throw error;
    return {
      name,
      kind: 'extract',
      actor: ctx.actor,
      passed: false,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      expected: redactSecrets(check.expected),
      message: errorMessage(error),
    };
  }
}

export interface RunOraclesInput {
  readonly checks: readonly OracleCheck[];
  readonly phase: 'init' | 'step';
  readonly stepIndex: number;
  readonly step?: TraceStep;
  readonly trace: Trace;
  readonly defaultActor: ResolvedTraceActor;
  readonly actors: Readonly<Record<string, ResolvedTraceActor>>;
  readonly operation: OperationContext;
  readonly defaultTimeoutMs: number;
}

export async function runOracleChecks(input: RunOraclesInput): Promise<OracleOutcome[]> {
  const outcomes: OracleOutcome[] = [];
  for (let i = 0; i < input.checks.length; i += 1) {
    input.operation.signal.throwIfAborted();
    const check = input.checks[i]!;
    const targetActorName = check.actor ?? input.defaultActor.name;
    const targetActor = input.actors[targetActorName];
    if (!targetActor) {
      throw new BrowserError('INVALID_ARGUMENT', `Oracle[${i}] references unknown actor "${targetActorName}".`);
    }
    const name = check.name ?? `${check.kind}#${i}`;
    const ctx: OracleExecutionContext = {
      phase: input.phase,
      stepIndex: input.stepIndex,
      ...(input.step ? { step: input.step } : {}),
      trace: input.trace,
      actor: targetActor.name,
      ...(targetActor.browser ? { browser: targetActor.browser } : {}),
      page: targetActor.page,
      context: targetActor.context,
      actors: input.actors,
      operation: input.operation,
    };

    const timeoutMs = Math.max(1, Math.min(input.defaultTimeoutMs, input.operation.timeoutMs));
    let outcome: OracleOutcome;
    switch (check.kind) {
      case 'native-assert':
        outcome = await runNativeAssertOracle(check, ctx, name, timeoutMs);
        break;
      case 'playwright-assert':
        outcome = await runPlaywrightOracle(check, ctx, name);
        break;
      case 'until':
        outcome = await runUntilOracle(check, ctx, name, timeoutMs);
        break;
      case 'extract':
        outcome = await runExtractOracle(check, ctx, name, timeoutMs);
        break;
    }
    outcomes.push(outcome);
    if (!outcome.passed) break;
  }
  return outcomes;
}
