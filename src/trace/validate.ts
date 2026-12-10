import { BrowserError } from '../errors.js';
import type { OracleCheck, Trace, TraceStep } from './types.js';

const VALID_STEP_KINDS = new Set(['action', 'environment']);
const VALID_ORACLE_KINDS = new Set(['native-assert', 'playwright-assert', 'until', 'extract']);
const FORBIDDEN_ORACLE_KEYS = new Set([
  'confidence',
  'minConfidence',
  'confidenceThreshold',
  'minSourceConfidence',
  'allowModelComplete',
  'trustModelCompletion',
  'selfReported',
  'modelVerdict',
  'llmVerdict',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Validates a plain-JSON trace before any browser or fault side effects run. */
export function validateTrace<Init = unknown, Param = unknown, Fault = unknown>(
  input: unknown,
): Trace<Init, Param, Fault> {
  if (!isPlainRecord(input)) {
    throw new BrowserError('INVALID_ARGUMENT', 'Trace must be a plain JSON object.');
  }
  if (!Object.hasOwn(input, 'init') || input.init === undefined) {
    throw new BrowserError('INVALID_ARGUMENT', 'Trace must define an "init" property.');
  }
  if (!Array.isArray(input.steps)) {
    throw new BrowserError('INVALID_ARGUMENT', 'Trace "steps" must be an array.');
  }

  const steps: TraceStep<Param>[] = [];
  for (let i = 0; i < input.steps.length; i += 1) {
    const raw = input.steps[i];
    if (!isPlainRecord(raw)) {
      throw new BrowserError('INVALID_ARGUMENT', `Trace step[${i}] must be a plain JSON object.`);
    }
    if (typeof raw.action !== 'string' || raw.action.trim().length === 0) {
      throw new BrowserError('INVALID_ARGUMENT', `Trace step[${i}].action must be a non-empty string.`);
    }
    if (typeof raw.kind !== 'string' || !VALID_STEP_KINDS.has(raw.kind)) {
      throw new BrowserError(
        'INVALID_ARGUMENT',
        `Trace step[${i}].kind must be "action" or "environment".`,
      );
    }
    if (raw.actor !== undefined && (typeof raw.actor !== 'string' || raw.actor.trim().length === 0)) {
      throw new BrowserError(
        'INVALID_ARGUMENT',
        `Trace step[${i}].actor must be a non-empty string when provided.`,
      );
    }
    steps.push({
      action: raw.action,
      kind: raw.kind as TraceStep<Param>['kind'],
      ...(Object.hasOwn(raw, 'param') && raw.param !== undefined ? { param: raw.param as Param } : {}),
      ...(typeof raw.actor === 'string' ? { actor: raw.actor } : {}),
    });
  }

  return {
    init: input.init as Init,
    steps,
    ...(Object.hasOwn(input, 'fault') && input.fault !== undefined ? { fault: input.fault as Fault } : {}),
  };
}

/** Validates an OracleCheck and rejects any non-deterministic or LLM-confidence-based configuration. */
export function validateOracleCheck(input: unknown, index = 0): OracleCheck {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}] must be an object.`);
  }
  const candidate = input as Record<string, unknown>;

  for (const key of Object.keys(candidate)) {
    if (FORBIDDEN_ORACLE_KEYS.has(key)) {
      throw new BrowserError(
        'INVALID_ARGUMENT',
        `Non-deterministic oracle configuration rejected at oracle[${index}]: property "${key}" is forbidden; verdicts must rely strictly on deterministic browser evidence.`,
      );
    }
  }

  const kind = candidate.kind;
  if (typeof kind !== 'string' || !VALID_ORACLE_KINDS.has(kind)) {
    throw new BrowserError(
      'INVALID_ARGUMENT',
      `Non-deterministic or unsupported oracle kind "${String(kind)}" at oracle[${index}]. Allowed deterministic kinds: native-assert, playwright-assert, until, extract.`,
    );
  }

  if (candidate.actor !== undefined && (typeof candidate.actor !== 'string' || candidate.actor.trim().length === 0)) {
    throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}].actor must be a non-empty string when provided.`);
  }
  if (candidate.name !== undefined && (typeof candidate.name !== 'string' || candidate.name.trim().length === 0)) {
    throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}].name must be a non-empty string when provided.`);
  }

  switch (kind) {
    case 'native-assert': {
      if (typeof candidate.assertion !== 'object' || candidate.assertion === null || Array.isArray(candidate.assertion)) {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}] ("native-assert") requires an assertion object.`);
      }
      if (candidate.observe !== undefined && typeof candidate.observe !== 'function') {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}].observe must be a function.`);
      }
      break;
    }
    case 'playwright-assert': {
      if (typeof candidate.assert !== 'function') {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}] ("playwright-assert") requires an assert function.`);
      }
      if (candidate.observe !== undefined && typeof candidate.observe !== 'function') {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}].observe must be a function.`);
      }
      break;
    }
    case 'until': {
      if (typeof candidate.check !== 'function') {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}] ("until") requires a check(page, op) function.`);
      }
      if (candidate.timeoutMs !== undefined && (typeof candidate.timeoutMs !== 'number' || !Number.isFinite(candidate.timeoutMs) || candidate.timeoutMs <= 0)) {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}].timeoutMs must be a positive finite number.`);
      }
      if (candidate.intervalMs !== undefined && (typeof candidate.intervalMs !== 'number' || !Number.isFinite(candidate.intervalMs) || candidate.intervalMs < 0)) {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}].intervalMs must be a non-negative finite number.`);
      }
      if (candidate.observe !== undefined && typeof candidate.observe !== 'function') {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}].observe must be a function.`);
      }
      break;
    }
    case 'extract': {
      if (typeof candidate.instruction !== 'string' || candidate.instruction.trim().length === 0) {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}] ("extract") requires a non-empty instruction string.`);
      }
      if (typeof candidate.schema !== 'object' || candidate.schema === null || typeof (candidate.schema as { safeParse?: unknown }).safeParse !== 'function') {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}] ("extract") requires a Zod schema.`);
      }
      if (!Object.hasOwn(candidate, 'expected')) {
        throw new BrowserError(
          'INVALID_ARGUMENT',
          `Oracle[${index}] ("extract") requires an "expected" value for deterministic comparison.`,
        );
      }
      if (candidate.compare !== undefined && typeof candidate.compare !== 'function') {
        throw new BrowserError('INVALID_ARGUMENT', `Oracle[${index}] ("extract").compare must be a function when provided.`);
      }
      break;
    }
  }

  return candidate as unknown as OracleCheck;
}

/** Deterministic structural deep equality for comparing extracted browser state against expected model state. */
export function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!deepEqual(left[i], right[i])) return false;
    }
    return true;
  }
  if (left instanceof Date && right instanceof Date) {
    return Object.is(left.getTime(), right.getTime());
  }
  if (left instanceof RegExp && right instanceof RegExp) {
    return left.source === right.source && left.flags === right.flags;
  }
  const leftKeys = Object.keys(left as Record<string, unknown>);
  const rightKeys = Object.keys(right as Record<string, unknown>);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key)) return false;
    if (!deepEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])) {
      return false;
    }
  }
  return true;
}
