import type { Page } from 'playwright-core';
import { BrowserError } from '../errors.js';
import { nativeReadOnly, type NativeCommand } from '../native-schemas.js';
import type { BlockedPolicyEvent } from '../safety-policy.js';
import type { BrowserOptions, OperationOptions } from '../types.js';
import { releaseContinuationPages } from './continuations.js';
import { acquirePageLease, hasPageLease, releasePageLeases } from './hosts.js';
import { SETTLE_GRACE_MS, classifyFailure, positiveInteger, settle, tabClosed, within, type ContinuationState, type Limits, type Operation } from './shared.js';

export function sanitizeBrowserOptions(options: BrowserOptions): BrowserOptions {
  const sanitized: BrowserOptions = { page: options.page };
  if (options.provider !== undefined) sanitized.provider = options.provider;
  if (options.model !== undefined) sanitized.model = options.model;
  if (options.timeoutMs !== undefined) sanitized.timeoutMs = options.timeoutMs;
  if (options.fetch !== undefined) sanitized.fetch = options.fetch;
  if (options.fileRoots !== undefined) sanitized.fileRoots = [...options.fileRoots];
  if (options.outputDir !== undefined) sanitized.outputDir = options.outputDir;
  if (options.allowEvaluate !== undefined) sanitized.allowEvaluate = options.allowEvaluate;
  if (options.captureDialogs !== undefined) sanitized.captureDialogs = options.captureDialogs;
  if (options.screenOnly !== undefined) sanitized.screenOnly = options.screenOnly;
  if (options.screenFollowPopups !== undefined) sanitized.screenFollowPopups = options.screenFollowPopups;
  if (options.allowCommand !== undefined) sanitized.allowCommand = options.allowCommand;
  if (options.decisionCacheFile !== undefined) sanitized.decisionCacheFile = options.decisionCacheFile;
  if (options.trajectoryFile !== undefined) sanitized.trajectoryFile = options.trajectoryFile;
  if (options.blockResources !== undefined) sanitized.blockResources = [...options.blockResources];
  if (options.allowedDomains !== undefined) sanitized.allowedDomains = [...options.allowedDomains];
  if (options.gpu !== undefined) sanitized.gpu = options.gpu;
  if (options.gpuInspect !== undefined) sanitized.gpuInspect = options.gpuInspect;
  if (options.storageStateTtlMs !== undefined) sanitized.storageStateTtlMs = options.storageStateTtlMs;
  if (options.safetyPolicy !== undefined) sanitized.safetyPolicy = options.safetyPolicy;
  if (options.allowUnverifiedRedirects !== undefined) sanitized.allowUnverifiedRedirects = options.allowUnverifiedRedirects;
  if (options.maxElements !== undefined) sanitized.maxElements = options.maxElements;
  if (options.maxTexts !== undefined) sanitized.maxTexts = options.maxTexts;
  if (options.maxCandidates !== undefined) sanitized.maxCandidates = options.maxCandidates;
  if (options.allowAction !== undefined) sanitized.allowAction = options.allowAction;
  return sanitized;
}

export function validateBrowserOptions(options: BrowserOptions): void {
  if (options.screenFollowPopups && !options.screenOnly) {
    throw new BrowserError('CONFIG', 'screenFollowPopups requires screenOnly; without it, the tabs tool selects new tabs.');
  }
}

export function resolveBrowserLimits(options: BrowserOptions): Limits {
  return {
    maxElements: positiveInteger(options.maxElements ?? 120, 'maxElements'),
    maxTexts: positiveInteger(options.maxTexts ?? 160, 'maxTexts'),
    maxCandidates: positiveInteger(options.maxCandidates ?? 250, 'maxCandidates'),
  };
}

export function isMutatingNativeCommand(parsed: NativeCommand): boolean {
  return (
    !nativeReadOnly.has(parsed.command) &&
    !(parsed.command === 'tabs' && parsed.action === 'list') &&
    !(parsed.command === 'downloads' && parsed.action === 'list')
  );
}

export function recordBlockedPolicyEvent(events: BlockedPolicyEvent[], event: BlockedPolicyEvent): void {
  events.push(event);
  if (events.length > 50) events.shift();
}

export async function disposeBrowserResources(resources: {
  readonly disposeNative: () => Promise<void>;
  readonly active?: Promise<unknown>;
  readonly invalidate: () => Promise<void>;
  readonly continuations: Map<string, ContinuationState>;
  readonly continuationPages: Map<Page, () => void>;
  readonly policyRouteCleanup?: () => Promise<void>;
  readonly closeScreenController?: () => void;
  readonly ownedCleanup?: () => Promise<void>;
}): Promise<void> {
  await within(
    (async () => {
      await resources.disposeNative();
      await resources.active?.catch(() => undefined);
      await resources.invalidate();
    })(),
    SETTLE_GRACE_MS,
  );
  resources.continuations.clear();
  releaseContinuationPages(resources.continuations, resources.continuationPages, true);
  await resources.policyRouteCleanup?.();
  resources.closeScreenController?.();
  await resources.ownedCleanup?.();
}

export async function runExclusiveOperation<T>(
  state: {
    readonly closed: boolean;
    readonly getActive: () => Promise<unknown> | undefined;
    readonly setActive: (task: Promise<unknown> | undefined) => void;
    readonly page: Page;
    readonly owner: object;
    readonly leasedPages: Set<Page>;
    readonly screenOnly: boolean;
    readonly defaultTimeoutMs: number;
    readonly lifetimeSignal: AbortSignal;
    readonly policyReady: Promise<void> | undefined;
    readonly guard: (command?: string) => void;
    readonly operate: (active: boolean) => void;
  },
  options: OperationOptions,
  fn: (operation: Operation) => Promise<T>,
  command?: string,
): Promise<T> {
  if (state.closed) throw new BrowserError('CLOSED', 'This browser session is closed.');
  if (state.getActive() || hasPageLease(state.page)) {
    throw new BrowserError('BUSY', 'This Page already has an active operation. Await it, or use a separate Page.', { retryable: true });
  }
  if (state.page.isClosed() && command !== 'tabs' && command !== 'screen') throw tabClosed();
  if (!(command === 'screen' && state.screenOnly)) state.guard(command);
  const timeoutMs = positiveInteger(options.timeoutMs ?? state.defaultTimeoutMs, 'timeoutMs');
  const budget = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([state.lifetimeSignal, budget, ...(options.signal ? [options.signal] : [])]);
  const operation: Operation = { signal, budget, deadline: performance.now() + timeoutMs, timeoutMs };
  if (signal.aborted) throw classifyFailure(signal.reason, operation, state.lifetimeSignal.reason, state.page.isClosed());
  acquirePageLease(state.page, state.owner, state.leasedPages);
  state.operate(true);
  const task = Promise.resolve().then(async () => { await state.policyReady; return fn(operation); });
  state.setActive(task);
  try {
    return await settle(task, signal);
  } catch (error) {
    throw classifyFailure(error, operation, state.lifetimeSignal.reason, state.page.isClosed());
  } finally {
    state.operate(false);
    if (state.getActive() === task) state.setActive(undefined);
    releasePageLeases(state.owner, state.leasedPages);
  }
}
