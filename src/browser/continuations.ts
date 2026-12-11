import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { RunOptions, RunResult } from '../types.js';
import {
  MAX_CONTINUATIONS,
  pageOrigin,
  unknownNonCommit,
  type ContinuationState,
  type GoalExecution,
} from './shared.js';

export interface ContinuationHost {
  page: () => Page;
  continuations: Map<string, ContinuationState>;
  continuationPages: Map<Page, () => void>;
  storeContinuation: (id: string, state: ContinuationState) => void;
}

export function storedRunOptions(options: RunOptions): RunOptions {
  const { signal: _signal, ...stored } = options;
  return {
    ...stored,
    ...(options.semanticInputs ? { semanticInputs: structuredClone(options.semanticInputs) } : {}),
    ...(options.values ? { values: structuredClone(options.values) } : {}),
    ...(options.expect ? { expect: structuredClone(options.expect) } : {}),
    ...(options.exclude ? { exclude: [...options.exclude] } : {}),
  };
}

export function releaseContinuationPages(
  continuations: Map<string, ContinuationState>,
  continuationPages: Map<Page, () => void>,
  all = false,
): void {
  const live = new Set(all ? [] : [...continuations.values()].map(entry => entry.page));
  for (const [page, onClose] of continuationPages) {
    if (!live.has(page)) {
      page.off('close', onClose);
      continuationPages.delete(page);
    }
  }
}

export function dropContinuation(host: ContinuationHost, id: string): void {
  host.continuations.delete(id);
  releaseContinuationPages(host.continuations, host.continuationPages);
}

export function storeContinuation(
  continuations: Map<string, ContinuationState>,
  continuationPages: Map<Page, () => void>,
  id: string,
  state: ContinuationState,
): void {
  continuations.delete(id);
  continuations.set(id, state);
  for (const oldest of continuations.keys()) {
    if (continuations.size <= MAX_CONTINUATIONS) break;
    continuations.delete(oldest);
  }
  if (!continuationPages.has(state.page) && !state.page.isClosed()) {
    const page = state.page;
    const onClose = () => {
      for (const [key, entry] of continuations) {
        if (entry.page === page) continuations.delete(key);
      }
      releaseContinuationPages(continuations, continuationPages);
    };
    page.once('close', onClose);
    continuationPages.set(page, onClose);
  }
  releaseContinuationPages(continuations, continuationPages);
}

export function attachContinuation(
  host: ContinuationHost,
  execution: GoalExecution,
  instruction: string,
  options: RunOptions,
  existingId?: string,
): RunResult {
  const { result, error, pendingUnknown, verifiedActionKeys, carried, resolutions } = execution;
  const finish = (value: RunResult): RunResult => {
    if (error) {
      error.partial = value;
      throw error;
    }
    return value;
  };
  if (result.status === 'complete' || result.status === 'healed' || host.page().isClosed()) {
    if (existingId) dropContinuation(host, existingId);
    return finish(result);
  }
  const checkpoints = result.checkpoints ?? [];
  const resumableMissing = (checkpoints.length > 0 || !!carried) && !unknownNonCommit(result);
  const resumableUnknown = !!pendingUnknown;
  if (!resumableMissing && !resumableUnknown) {
    if (existingId) dropContinuation(host, existingId);
    return finish(result);
  }
  const id = existingId ?? randomUUID();
  host.storeContinuation(id, {
    ...(resolutions ? { resolutions: structuredClone(resolutions) } : {}),
    ...(carried ? { carried: structuredClone(carried) } : {}),
    page: host.page(),
    origin: pageOrigin(host.page()),
    instruction,
    options: storedRunOptions(options),
    checkpoints: structuredClone(checkpoints),
    checkpointedInputs: [...new Set(checkpoints.flatMap(checkpoint => checkpoint.inputPaths))],
    ...(pendingUnknown ? { pendingUnknown: structuredClone(pendingUnknown) } : {}),
    ...(verifiedActionKeys ? { verifiedActionKeys: [...verifiedActionKeys] } : {}),
  });
  return finish({
    ...result,
    continuation: { id, reason: result.reason, ...(pendingUnknown ? { pendingEffect: 'commit' as const } : {}) },
  });
}
