import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { BrowserError } from './errors.js';
import type { SafetyPolicy, StorageStateFreshness } from './safety-policy-core.js';

export {
  evaluateSafetyPolicy,
  globToRegExp,
  matchesAllowedDomain,
  type BlockedPolicyEvent,
  type BlockedRequestRule,
  type SafetyPolicy,
  type StorageStateFreshness,
} from './safety-policy-core.js';

const safetyPolicySchema = z.object({
  allowedOrigins: z.array(z.string().min(1)).optional(),
  enforceSubresourceOrigins: z.boolean().optional(),
  blockedUrlPatterns: z.array(z.string().min(1)).optional(),
  blockedRequests: z.array(z.object({
    method: z.string().min(1).optional(),
    urlPattern: z.string().min(1),
    reason: z.string().optional(),
  }).strict()).optional(),
}).strict();

/** Loads and validates a JSON safety policy file. */
export function loadSafetyPolicyFile(path: string): SafetyPolicy {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); }
  catch { throw new BrowserError('INVALID_ARGUMENT', `Safety policy file could not be read: ${path}`); }
  let json: unknown;
  try { json = JSON.parse(raw); }
  catch { throw new BrowserError('INVALID_ARGUMENT', `Safety policy file must be valid JSON: ${path}`); }
  const parsed = safetyPolicySchema.safeParse(json);
  if (!parsed.success) {
    throw new BrowserError('INVALID_ARGUMENT', `Invalid safety policy: ${parsed.error.issues.map(i => i.message).join('; ')}`);
  }
  return parsed.data;
}

/** Checks whether a saved Playwright storageState file exists and is within the configured TTL. */
export function checkStorageStateFreshness(path: string, ttlMs: number): StorageStateFreshness {
  try {
    const st = statSync(path);
    const ageMs = Math.max(0, Date.now() - st.mtimeMs);
    return { path, exists: true, fresh: ageMs <= ttlMs, ageMs: Math.round(ageMs), ttlMs };
  } catch {
    return { path, exists: false, fresh: false, ttlMs };
  }
}
