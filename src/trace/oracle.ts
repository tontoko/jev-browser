import type { JevBrowser } from '../browser.js';
import { redactString } from '../redact.js';
import {
  diffStates,
  sanitizeFailure,
  sanitizeUrl,
  type CompletedTraceStep,
  type TraceFieldDiff,
  type TraceReplayFailure,
} from './diagnostics.js';
import type { Trace, TraceStep } from './schema.js';
import type { TraceOracleContext, TraceOracleVerdict, UnverifiedTraceReplayAdapter } from './types.js';

export function safePageUrl(browser: JevBrowser | undefined): string | undefined {
  if (!browser) return undefined;
  try {
    if (browser.isClosed || browser.page.isClosed()) return undefined;
    return sanitizeUrl(browser.page.url());
  } catch {
    return undefined;
  }
}

export function collectActorUrls(actors: Readonly<Record<string, JevBrowser>>): Record<string, string> | undefined {
  const entries: [string, string][] = [];
  for (const [name, browser] of Object.entries(actors)) {
    const url = safePageUrl(browser);
    if (url) entries.push([name, url]);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return redactString(error.message);
  return redactString(String(error));
}

function isOracleVerdict(value: unknown): value is TraceOracleVerdict {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return Object.hasOwn(record, 'ok') && typeof record.ok === 'boolean';
}

function describeInvalidVerdict(verdict: unknown): string {
  if (verdict === null) return 'null';
  if (Array.isArray(verdict)) return 'array';
  if (typeof verdict === 'object') {
    const record = verdict as Record<string, unknown>;
    if (!Object.hasOwn(record, 'ok')) return 'object without boolean `ok` field';
    return `object with non-boolean \`ok\` (${typeof record.ok})`;
  }
  return typeof verdict;
}

export interface OracleCheckParams {
  readonly adapter: UnverifiedTraceReplayAdapter;
  readonly trace: Trace;
  readonly phase: 'init' | 'step';
  readonly stepIndex: number | null;
  readonly step?: TraceStep;
  readonly actor?: string;
  readonly expectedState: unknown;
  readonly browser?: JevBrowser;
  readonly actors: Readonly<Record<string, JevBrowser>>;
  readonly completedSteps: readonly CompletedTraceStep[];
  readonly signal?: AbortSignal;
  readonly allowUnverifiedReplay: boolean;
}

export async function runDeterministicOracle(params: OracleCheckParams): Promise<TraceReplayFailure | undefined> {
  const {
    adapter,
    trace,
    phase,
    stepIndex,
    step,
    actor,
    expectedState,
    browser,
    actors,
    completedSteps,
    signal,
    allowUnverifiedReplay,
  } = params;
  const oracleCtx: TraceOracleContext = {
    phase,
    stepIndex,
    ...(step ? { step } : {}),
    ...(actor !== undefined ? { actor } : {}),
    expectedState,
    ...(browser ? { browser, page: browser.page } : {}),
    actors,
    trace,
    ...(signal ? { signal } : {}),
  };

  const buildFailure = (
    message: string,
    observedState: unknown,
    diffs: readonly TraceFieldDiff[],
  ): TraceReplayFailure =>
    sanitizeFailure({
      phase: 'oracle',
      stepIndex,
      ...(step ? { action: step.action, kind: step.kind } : {}),
      ...(step?.param !== undefined ? { param: step.param } : {}),
      ...(actor !== undefined ? { actor } : {}),
      message,
      ...(expectedState !== undefined ? { expectedState } : {}),
      ...(observedState !== undefined ? { observedState } : {}),
      diffs,
      completedSteps: [...completedSteps],
      ...(safePageUrl(browser) ? { url: safePageUrl(browser) } : {}),
      ...(collectActorUrls(actors) ? { urls: collectActorUrls(actors) } : {}),
    });

  if (adapter.observe && expectedState === undefined && !adapter.verify && !allowUnverifiedReplay) {
    const targetLabel = phase === 'init' ? 'Init phase' : `Step ${stepIndex}`;
    return buildFailure(
      redactString(
        `${targetLabel} omits expected state (\`step.state\`) and no \`adapter.verify\` oracle is configured; provide \`step.state\`, configure \`adapter.verify\`, or set \`options.allowUnverifiedReplay: true\`.`,
      ),
      undefined,
      [],
    );
  }

  if (adapter.observe && expectedState !== undefined) {
    try {
      const observedState = await adapter.observe(oracleCtx);
      const diffs = adapter.compareState
        ? adapter.compareState(expectedState, observedState, oracleCtx)
        : diffStates(expectedState, observedState);
      if (diffs.length > 0) {
        return buildFailure(
          `Observed browser state diverged from expected ${phase === 'init' ? 'init' : 'step'} state (${diffs.length} diff${diffs.length === 1 ? '' : 's'}).`,
          observedState,
          diffs,
        );
      }
    } catch (error) {
      return buildFailure(`Oracle observe failed: ${errorMessage(error)}`, undefined, []);
    }
  }

  if (adapter.verify) {
    try {
      const verdict: unknown = await adapter.verify(oracleCtx);
      if (verdict !== undefined) {
        if (!isOracleVerdict(verdict)) {
          return buildFailure(
            redactString(
              `Oracle verify returned an invalid verdict (${describeInvalidVerdict(verdict)}) at ${phase === 'init' ? 'init' : `step ${stepIndex}`}; expected undefined or { ok: boolean }.`,
            ),
            undefined,
            [],
          );
        }
        if (verdict.ok === false) {
          const diffs =
            verdict.diffs ??
            (expectedState !== undefined && verdict.observedState !== undefined
              ? diffStates(expectedState, verdict.observedState)
              : []);
          return buildFailure(
            verdict.message ?? `Deterministic oracle verification failed at ${phase === 'init' ? 'init' : `step ${stepIndex}`}.`,
            verdict.observedState,
            diffs,
          );
        }
      }
    } catch (error) {
      return buildFailure(`Oracle verify failed: ${errorMessage(error)}`, undefined, []);
    }
  }

  return undefined;
}
