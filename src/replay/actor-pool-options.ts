import type { BrowserContextOptions, Page } from 'playwright-core';
import { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import type { ActorBrowserOptions } from './actor-pool-types.js';

export function validateActorId(actorId: string): string {
  if (typeof actorId !== 'string' || actorId.trim().length === 0) {
    throw new BrowserError('INVALID_ARGUMENT', 'Actor ID must be a non-empty string.');
  }
  return actorId;
}

export function isJevBrowser(target: Page | JevBrowser): target is JevBrowser {
  return target instanceof JevBrowser;
}

export function extractActorFromParam(param: unknown): string | undefined {
  if (!param || typeof param !== 'object' || Array.isArray(param)) return undefined;
  const candidate = (param as Record<string, unknown>).actor;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : undefined;
}

function cloneVisionOption(
  vision: ActorBrowserOptions['vision'],
): ActorBrowserOptions['vision'] {
  if (!vision || typeof vision !== 'object' || 'describe' in vision) {
    return vision;
  }
  return { ...vision };
}

function cloneJudgeOption(
  judge: ActorBrowserOptions['judge'],
): ActorBrowserOptions['judge'] {
  if (!judge || typeof judge !== 'object' || 'judge' in judge) {
    return judge;
  }
  return { ...judge };
}

/**
 * Defensively copies an `ActorBrowserOptions` object so later caller mutations
 * cannot alter encapsulated pool state while preserving runtime callbacks and handles.
 */
export function cloneActorBrowserOptions(
  options: ActorBrowserOptions | undefined,
): ActorBrowserOptions | undefined {
  if (!options) return undefined;
  const copy: ActorBrowserOptions = { ...options };
  if (options.headers !== undefined) copy.headers = { ...options.headers };
  if (options.fileRoots !== undefined) copy.fileRoots = [...options.fileRoots];
  if (options.blockResources !== undefined) copy.blockResources = [...options.blockResources];
  if (options.allowedDomains !== undefined) copy.allowedDomains = [...options.allowedDomains];
  if (options.vision !== undefined) copy.vision = cloneVisionOption(options.vision);
  if (options.judge !== undefined) copy.judge = cloneJudgeOption(options.judge);
  return copy;
}

/** Defensively copies a per-actor map of `ActorBrowserOptions`. */
export function cloneActorBrowserOptionsMap(
  map: Readonly<Record<string, ActorBrowserOptions>> | undefined,
): Readonly<Record<string, ActorBrowserOptions>> | undefined {
  if (!map) return undefined;
  const copy: Record<string, ActorBrowserOptions> = {};
  for (const [actorId, value] of Object.entries(map)) {
    const cloned = cloneActorBrowserOptions(value);
    if (cloned) copy[actorId] = cloned;
  }
  return copy;
}

function cloneStorageState(
  storageState: BrowserContextOptions['storageState'],
): BrowserContextOptions['storageState'] {
  if (!storageState || typeof storageState !== 'object') return storageState;
  return {
    ...storageState,
    cookies: storageState.cookies.map(cookie => ({ ...cookie })),
    origins: storageState.origins.map(origin => ({
      ...origin,
      localStorage: origin.localStorage.map(entry => ({ ...entry })),
    })),
  };
}

/**
 * Defensively copies a `BrowserContextOptions` object including credential-bearing
 * nested fields (`extraHTTPHeaders`, `httpCredentials`, and `storageState`).
 */
export function cloneBrowserContextOptions(
  options: BrowserContextOptions | undefined,
): BrowserContextOptions | undefined {
  if (!options) return undefined;
  const copy: BrowserContextOptions = { ...options };
  if (options.extraHTTPHeaders !== undefined) {
    copy.extraHTTPHeaders = { ...options.extraHTTPHeaders };
  }
  if (options.httpCredentials !== undefined) {
    copy.httpCredentials = { ...options.httpCredentials };
  }
  if (options.storageState !== undefined) {
    copy.storageState = cloneStorageState(options.storageState);
  }
  return copy;
}

/** Defensively copies a per-actor map of `BrowserContextOptions`. */
export function cloneBrowserContextOptionsMap(
  map: Readonly<Record<string, BrowserContextOptions>> | undefined,
): Readonly<Record<string, BrowserContextOptions>> | undefined {
  if (!map) return undefined;
  const copy: Record<string, BrowserContextOptions> = {};
  for (const [actorId, value] of Object.entries(map)) {
    const cloned = cloneBrowserContextOptions(value);
    if (cloned) copy[actorId] = cloned;
  }
  return copy;
}
