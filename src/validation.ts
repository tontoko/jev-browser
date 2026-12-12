import type { z } from 'zod';
import {
  BrowserError,
  formatValidationSummary,
  sanitizeValidationIssues,
  type RawValidationIssue,
  type ValidationIssue,
} from './errors.js';

export type { RawValidationIssue, ValidationIssue };

/** Build a sanitized INVALID_ARGUMENT BrowserError with machine-readable field issues. */
export function validationError(
  command: string,
  issues: readonly RawValidationIssue[],
  extraDetails?: Record<string, unknown>,
): BrowserError {
  const fields = sanitizeValidationIssues(issues);
  const error = new BrowserError('INVALID_ARGUMENT', `Invalid arguments for ${command}: ${formatValidationSummary(fields)}.`);
  error.details = { command, issues: fields, ...extraDetails };
  return error;
}

/** Validate input against a Zod schema and throw a sanitized INVALID_ARGUMENT BrowserError on failure. */
export function parseWithSchema<T extends z.ZodType>(command: string, schema: T, input: unknown): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw validationError(command, parsed.error.issues);
  return parsed.data;
}
