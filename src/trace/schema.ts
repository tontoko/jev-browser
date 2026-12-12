import { z } from 'zod';
import { BrowserError } from '../errors.js';
import { redactSecrets, redactString } from '../redact.js';

export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = readonly JsonValue[];
export type JsonObject = { readonly [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

export type TraceStepKind = 'action' | 'environment';

export interface TraceStep {
  readonly action: string;
  readonly kind: TraceStepKind;
  readonly param?: JsonValue;
  readonly state?: JsonValue;
  readonly actor?: string;
}

export type TraceFaultItem = string | JsonObject;
export type TraceFault = TraceFaultItem | readonly TraceFaultItem[];

export interface Trace {
  readonly init: JsonValue;
  readonly steps: readonly TraceStep[];
  readonly fault?: TraceFault;
}

export interface ParseTraceOptions {
  /** Maximum permitted number of steps in a materialized trace (default 1000). */
  maxSteps?: number;
}

export const DEFAULT_MAX_TRACE_STEPS = 1000;
const MAX_JSON_DEPTH = 32;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates that a value is strictly plain JSON (no cycles, functions, symbols,
 * BigInt, NaN/Infinity, undefined entries, or class instances) within a bounded depth.
 */
function assertPlainJson(value: unknown, path: string, depth: number, seen: WeakSet<object>): string | undefined {
  if (depth > MAX_JSON_DEPTH) return `${path}: maximum JSON nesting depth (${MAX_JSON_DEPTH}) exceeded`;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? undefined : `${path}: non-finite number is not valid JSON`;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return `${path}: circular reference is not valid JSON`;
    seen.add(value);
    try {
      for (let i = 0; i < value.length; i += 1) {
        const err = assertPlainJson(value[i], `${path}[${i}]`, depth + 1, seen);
        if (err) return err;
      }
      return undefined;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) return `${path}: circular reference is not valid JSON`;
    seen.add(value);
    try {
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined) return `${path}.${key}: undefined is not valid JSON`;
        const err = assertPlainJson(entry, `${path}.${key}`, depth + 1, seen);
        if (err) return err;
      }
      return undefined;
    } finally {
      seen.delete(value);
    }
  }
  return `${path}: expected a plain JSON value`;
}

const jsonValueSchema: z.ZodType<JsonValue> = z.custom<JsonValue>(
  value => assertPlainJson(value, '$', 0, new WeakSet()) === undefined,
  { message: 'Expected a plain JSON value' },
);

const nonEmptyPlainObjectSchema: z.ZodType<JsonObject> = z.custom<JsonObject>(
  value => isPlainObject(value) && Object.keys(value).length > 0 && assertPlainJson(value, '$', 0, new WeakSet()) === undefined,
  { message: 'Expected a non-empty plain JSON object' },
);

const faultItemSchema: z.ZodType<TraceFaultItem> = z.union([
  z.string().trim().min(1),
  nonEmptyPlainObjectSchema,
]);

const faultSchema = z.union([
  faultItemSchema,
  z.array(faultItemSchema).min(1),
]);

const traceStepSchema = z
  .object({
    action: z.string().trim().min(1),
    kind: z.enum(['action', 'environment']),
    param: jsonValueSchema.optional(),
    state: jsonValueSchema.optional(),
    actor: z.string().trim().min(1).optional(),
  })
  .strict();

const traceSchema = z
  .object({
    init: jsonValueSchema,
    steps: z.array(traceStepSchema),
    fault: z.union([faultSchema, z.null()]).optional(),
  })
  .strict();

function resolveMaxSteps(options?: ParseTraceOptions): number {
  const maxSteps = options?.maxSteps ?? DEFAULT_MAX_TRACE_STEPS;
  if (typeof maxSteps !== 'number' || !Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new BrowserError('INVALID_ARGUMENT', 'maxSteps must be a positive integer.');
  }
  return maxSteps;
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .slice(0, 5)
    .map(issue => {
      const loc = issue.path.length > 0 ? issue.path.join('.') : 'trace';
      return `${loc}: ${issue.message}`;
    })
    .join('; ');
}

/**
 * Validates and normalizes a plain JSON statewalk trace `{ init, steps, fault? }`.
 * Accepts either a parsed plain JS object or a JSON string.
 * Fails closed with `BrowserError('INVALID_ARGUMENT')` on malformed payloads or excessive step counts.
 * Zero-copy for `init`, `param`, `state`, and `fault`: callers must treat parsed traces and their
 * underlying input objects as immutable during replay.
 */
export function parseTrace(input: unknown, options?: ParseTraceOptions): Trace {
  const maxSteps = resolveMaxSteps(options);
  let candidate: unknown = input;
  if (typeof input === 'string') {
    try {
      candidate = JSON.parse(input);
    } catch (error) {
      const detail = error instanceof Error ? redactString(error.message) : 'Malformed JSON';
      throw new BrowserError('INVALID_ARGUMENT', `Invalid trace JSON: ${detail}`);
    }
  }

  if (!isPlainObject(candidate)) {
    throw new BrowserError('INVALID_ARGUMENT', 'Invalid trace payload: expected a plain JSON object { init, steps, fault? }.');
  }

  // Check step count before deep schema validation to bound work on huge arrays.
  if (Array.isArray(candidate.steps) && candidate.steps.length > maxSteps) {
    const err = new BrowserError(
      'INVALID_ARGUMENT',
      `Trace step count (${candidate.steps.length}) exceeds maxSteps (${maxSteps}).`,
    );
    err.details = { maxSteps, actualSteps: candidate.steps.length };
    throw err;
  }

  const parsed = traceSchema.safeParse(candidate);
  if (!parsed.success) {
    const summary = redactString(formatZodIssues(parsed.error.issues));
    const err = new BrowserError('INVALID_ARGUMENT', `Invalid trace payload: ${summary}`);
    err.details = redactSecrets({
      issues: parsed.error.issues.slice(0, 5).map(issue => ({
        path: issue.path.map(String),
        code: issue.code,
        message: issue.message,
      })),
    });
    throw err;
  }

  const data = parsed.data;
  if (data.steps.length > maxSteps) {
    const err = new BrowserError(
      'INVALID_ARGUMENT',
      `Trace step count (${data.steps.length}) exceeds maxSteps (${maxSteps}).`,
    );
    err.details = { maxSteps, actualSteps: data.steps.length };
    throw err;
  }

  const steps: TraceStep[] = data.steps.map(step => ({
    action: step.action,
    kind: step.kind,
    ...(step.param !== undefined ? { param: step.param } : {}),
    ...(step.state !== undefined ? { state: step.state } : {}),
    ...(step.actor !== undefined ? { actor: step.actor } : {}),
  }));

  return {
    init: data.init,
    steps,
    ...(data.fault !== undefined && data.fault !== null ? { fault: data.fault } : {}),
  };
}

function isFaultList(fault: TraceFault): fault is readonly TraceFaultItem[] {
  return Array.isArray(fault);
}

/** Normalizes `trace.fault` into a list of fault items for execution. */
export function normalizeTraceFaults(fault: TraceFault | undefined): readonly TraceFaultItem[] {
  if (fault === undefined) return [];
  return isFaultList(fault) ? fault : [fault];
}

/** Extracts a handler lookup key from a fault item (string or object with name/kind/type/fault). */
export function faultLookupKey(fault: TraceFaultItem): string | undefined {
  if (typeof fault === 'string') return fault;
  for (const field of ['name', 'kind', 'type', 'fault'] as const) {
    const value = fault[field];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return undefined;
}
