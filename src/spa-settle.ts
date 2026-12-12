import type { Captured } from './observation.js';
import type { OperationContext } from './types.js';
import { routeIdentityKey } from './url-identity.js';

/** Short bounded window after an action to catch asynchronous SPA transitions before evaluating `until`. */
export const POST_ACTION_TRANSITION_WINDOW_MS = 150;

export interface BusySettleContext {
  lastSettledKey: string | undefined;
  settleTimeoutMs: number;
  operation: () => OperationContext;
  capture: () => Promise<Captured>;
  waitForChange: (captured: Captured, timeoutMs: number, signal: AbortSignal) => Promise<boolean>;
}

export interface BusySettleResult {
  observed: Captured;
  settledKey: string | undefined;
}

export function busyObservationKey(captured: Captured): string {
  return JSON.stringify({
    route: routeIdentityKey(captured.rawURL),
    changeKeys: captured.changeKeys,
  });
}

/**
 * Wait within a bounded budget for `aria-busy="true"` loading skeletons to clear
 * before handing a snapshot to `decide()` or evaluating `options.until`.
 * Tracks the last settled change key so a permanently stuck `aria-busy="true"` never stalls a run.
 */
export async function settleBusyObservation(
  initial: Captured,
  ctx: BusySettleContext,
): Promise<BusySettleResult> {
  if (!initial.data.busy) {
    return { observed: initial, settledKey: undefined };
  }
  const initialKey = busyObservationKey(initial);
  if (initialKey === ctx.lastSettledKey) {
    return { observed: initial, settledKey: ctx.lastSettledKey };
  }
  const op = ctx.operation();
  op.signal.throwIfAborted();
  const budgetMs = Math.min(op.timeoutMs, ctx.settleTimeoutMs);
  const deadline = performance.now() + budgetMs;
  let current = initial;

  while (current.data.busy) {
    const currentOp = ctx.operation();
    currentOp.signal.throwIfAborted();
    const remaining = Math.min(currentOp.timeoutMs, Math.floor(deadline - performance.now()));
    if (remaining <= 0) break;
    const changed = await ctx.waitForChange(current, remaining, currentOp.signal);
    currentOp.signal.throwIfAborted();
    if (!changed) break;
    current = await ctx.capture();
  }

  return {
    observed: current,
    settledKey: current.data.busy ? busyObservationKey(current) : undefined,
  };
}

/**
 * Wait through a short bounded post-action transition window so delayed SPA loading states
 * (e.g. mounting `aria-busy="true"` asynchronously after a click) are observed and settled
 * before `options.until` is evaluated.
 */
export async function settlePostActionTransition(
  previous: Captured,
  ctx: BusySettleContext,
): Promise<BusySettleResult> {
  const op = ctx.operation();
  op.signal.throwIfAborted();
  const transitionBudget = Math.min(POST_ACTION_TRANSITION_WINDOW_MS, ctx.settleTimeoutMs, op.timeoutMs);
  if (transitionBudget > 0) {
    await ctx.waitForChange(previous, transitionBudget, op.signal);
    op.signal.throwIfAborted();
  }
  const fresh = await ctx.capture();
  return settleBusyObservation(fresh, ctx);
}
