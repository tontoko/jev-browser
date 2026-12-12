import { BrowserError } from '../errors.js';

export interface StepActorCandidate {
  readonly actor?: unknown;
  readonly param?: unknown;
}

/**
 * Validates and normalizes an actor ID by trimming surrounding whitespace.
 * Throws `BrowserError('INVALID_ARGUMENT')` when the ID is not a non-empty string.
 */
export function normalizeActorId(actorId: string): string {
  if (typeof actorId !== 'string' || actorId.trim().length === 0) {
    throw new BrowserError('INVALID_ARGUMENT', 'Actor ID must be a non-empty string.');
  }
  return actorId.trim();
}

/**
 * Trims an optional actor ID, returning `undefined` when absent, non-string, or blank.
 */
export function normalizeOptionalActorId(actorId: unknown): string | undefined {
  if (typeof actorId !== 'string') return undefined;
  const trimmed = actorId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extracts and trims `param.actor` from a plain object step parameter when present.
 */
export function extractActorFromParam(param: unknown): string | undefined {
  if (!param || typeof param !== 'object' || Array.isArray(param)) return undefined;
  return normalizeOptionalActorId((param as Record<string, unknown>).actor);
}

/**
 * Resolves the normalized logical actor ID for a trace step in deterministic precedence order:
 * `step.actor` -> `step.param.actor` -> `defaultActor` -> `poolDefaultActor`.
 */
export function resolveStepActor(
  step: StepActorCandidate | undefined,
  defaultActor?: string,
  poolDefaultActor?: string,
): string | undefined {
  return (
    normalizeOptionalActorId(step?.actor) ??
    extractActorFromParam(step?.param) ??
    normalizeOptionalActorId(defaultActor) ??
    normalizeOptionalActorId(poolDefaultActor)
  );
}
