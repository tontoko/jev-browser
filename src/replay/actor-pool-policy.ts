import type { Browser, BrowserContext, BrowserContextOptions, Page } from 'playwright-core';
import type { JevBrowser } from '../browser.js';
import { hasNetworkOrGpuPolicy, installContextNetworkPolicies } from '../browser/launch-and-policy.js';
import { BrowserError } from '../errors.js';
import type { BlockedPolicyEvent, SafetyPolicy } from '../safety-policy.js';
import type {
  ActorBrowserOptions,
  ActorSession,
  ActorSessionPoolMode,
  ActorSessionPoolOptions,
} from './actor-pool-types.js';

function cloneSafetyPolicy(policy: SafetyPolicy): SafetyPolicy {
  return {
    ...(policy.allowedOrigins !== undefined ? { allowedOrigins: [...policy.allowedOrigins] } : {}),
    ...(policy.enforceSubresourceOrigins !== undefined
      ? { enforceSubresourceOrigins: policy.enforceSubresourceOrigins }
      : {}),
    ...(policy.blockedUrlPatterns !== undefined ? { blockedUrlPatterns: [...policy.blockedUrlPatterns] } : {}),
    ...(policy.blockedRequests !== undefined
      ? { blockedRequests: policy.blockedRequests.map(rule => ({ ...rule })) }
      : {}),
  };
}

export function snapshotActorBrowserOptions(options: ActorBrowserOptions | undefined): ActorBrowserOptions | undefined {
  if (!options) return undefined;
  return {
    ...options,
    ...(options.blockResources !== undefined ? { blockResources: [...options.blockResources] } : {}),
    ...(options.allowedDomains !== undefined ? { allowedDomains: [...options.allowedDomains] } : {}),
    ...(options.fileRoots !== undefined ? { fileRoots: [...options.fileRoots] } : {}),
    ...(options.headers !== undefined ? { headers: { ...options.headers } } : {}),
    ...(options.safetyPolicy !== undefined ? { safetyPolicy: cloneSafetyPolicy(options.safetyPolicy) } : {}),
  };
}

function snapshotActorOptionsMap(
  map: Readonly<Record<string, ActorBrowserOptions>> | undefined,
): ReadonlyMap<string, ActorBrowserOptions> {
  const result = new Map<string, ActorBrowserOptions>();
  if (!map) return result;
  for (const [id, opts] of Object.entries(map)) {
    const snap = snapshotActorBrowserOptions(opts);
    if (snap) result.set(id, snap);
  }
  return result;
}

function snapshotActorContextOptionsMap(
  map: Readonly<Record<string, BrowserContextOptions>> | undefined,
): ReadonlyMap<string, BrowserContextOptions> {
  const result = new Map<string, BrowserContextOptions>();
  if (!map) return result;
  for (const [id, opts] of Object.entries(map)) {
    result.set(id, { ...opts });
  }
  return result;
}

export type SnapshottedPoolOptions =
  | {
      readonly mode: 'single';
      readonly page?: Page;
      readonly browser?: JevBrowser;
      readonly defaultActorId?: string;
      readonly browserOptions?: ActorBrowserOptions;
    }
  | {
      readonly mode: 'shared-context';
      readonly context: BrowserContext;
      readonly initialActors: ReadonlyArray<readonly [string, Page | JevBrowser]>;
      readonly defaultActorId?: string;
      readonly browserOptions?: ActorBrowserOptions;
      readonly actorOptions: ReadonlyMap<string, ActorBrowserOptions>;
      readonly allowDynamicActors: boolean;
      readonly onActorCreated?: (session: ActorSession) => Promise<void> | void;
    }
  | {
      readonly mode: 'isolated-context';
      readonly browser: Browser;
      readonly initialActors: ReadonlyArray<readonly [string, Page | JevBrowser]>;
      readonly defaultActorId?: string;
      readonly contextOptions?: BrowserContextOptions;
      readonly actorContextOptions: ReadonlyMap<string, BrowserContextOptions>;
      readonly browserOptions?: ActorBrowserOptions;
      readonly actorOptions: ReadonlyMap<string, ActorBrowserOptions>;
      readonly allowDynamicActors: boolean;
      readonly onActorCreated?: (session: ActorSession) => Promise<void> | void;
    }
  | {
      readonly mode: 'fixed';
      readonly initialActors: ReadonlyArray<readonly [string, Page | JevBrowser]>;
      readonly defaultActorId?: string;
      readonly browserOptions?: ActorBrowserOptions;
      readonly actorOptions: ReadonlyMap<string, ActorBrowserOptions>;
    };

export function snapshotPoolOptions(options: ActorSessionPoolOptions): SnapshottedPoolOptions {
  const browserOptions = snapshotActorBrowserOptions(options.browserOptions);
  if (options.mode === 'single') {
    return {
      mode: 'single',
      page: options.page,
      browser: options.browser,
      defaultActorId: options.defaultActorId,
      browserOptions,
    };
  }
  if (options.mode === 'shared-context') {
    return {
      mode: 'shared-context',
      context: options.context,
      initialActors: options.actors ? Object.entries(options.actors) : [],
      defaultActorId: options.defaultActorId,
      browserOptions,
      actorOptions: snapshotActorOptionsMap(options.actorOptions),
      allowDynamicActors: options.allowDynamicActors !== false,
      onActorCreated: options.onActorCreated,
    };
  }
  if (options.mode === 'isolated-context') {
    return {
      mode: 'isolated-context',
      browser: options.browser,
      initialActors: options.actors ? Object.entries(options.actors) : [],
      defaultActorId: options.defaultActorId,
      contextOptions: options.contextOptions ? { ...options.contextOptions } : undefined,
      actorContextOptions: snapshotActorContextOptionsMap(options.actorContextOptions),
      browserOptions,
      actorOptions: snapshotActorOptionsMap(options.actorOptions),
      allowDynamicActors: options.allowDynamicActors !== false,
      onActorCreated: options.onActorCreated,
    };
  }
  return {
    mode: 'fixed',
    initialActors: Object.entries(options.actors),
    defaultActorId: options.defaultActorId,
    browserOptions,
    actorOptions: snapshotActorOptionsMap(options.actorOptions),
  };
}

interface ContextPolicyEntry {
  readonly actors: Set<string>;
  readonly perActorPolicyOwners: Set<string>;
  installed?: {
    readonly ready: Promise<unknown>;
    readonly cleanup: () => Promise<void>;
  };
}

export class ContextPolicyCoordinator {
  private readonly contexts = new Map<BrowserContext, ContextPolicyEntry>();

  constructor(
    private readonly recordBlocked: (event: BlockedPolicyEvent) => void,
    private readonly sharedContext?: BrowserContext,
  ) {}

  installSharedContextPolicy(context: BrowserContext, options: ActorBrowserOptions): void {
    const entry = this.getOrCreate(context);
    if (entry.installed) return;
    entry.installed = installContextNetworkPolicies(context, options, this.recordBlocked);
  }

  validateActorPolicy(params: {
    mode: ActorSessionPoolMode;
    actorId: string;
    context: BrowserContext;
    hasPerActorPolicy: boolean;
    excludeActorId?: string;
  }): void {
    const { mode, actorId, context, hasPerActorPolicy, excludeActorId } = params;
    if (mode === 'shared-context' && hasPerActorPolicy) {
      throw new BrowserError(
        'CONFIG',
        `Actor "${actorId}" cannot specify per-actor network or GPU policies in shared-context mode; configure shared policies via browserOptions or use isolated-context mode.`,
      );
    }
    const entry = this.contexts.get(context);
    if (!entry) return;
    const otherActors = [...entry.actors].filter(id => id !== excludeActorId);
    if (otherActors.length === 0) return;

    if (hasPerActorPolicy) {
      throw new BrowserError(
        'CONFIG',
        `Actor "${actorId}" shares a BrowserContext with other actors and cannot specify per-actor network or GPU policies; configure shared policies via browserOptions.`,
      );
    }
    const existingOverrideOwner = otherActors.find(id => entry.perActorPolicyOwners.has(id));
    if (existingOverrideOwner !== undefined) {
      throw new BrowserError(
        'CONFIG',
        `Actor "${actorId}" shares a BrowserContext with actor "${existingOverrideOwner}" which specifies per-actor network or GPU policies; configure shared policies via browserOptions.`,
      );
    }
  }

  attachActorContext(params: {
    actorId: string;
    context: BrowserContext;
    ownsBrowser: boolean;
    effectiveOptions: ActorBrowserOptions | undefined;
    hasPerActorPolicy: boolean;
  }): void {
    const { actorId, context, ownsBrowser, effectiveOptions, hasPerActorPolicy } = params;
    const entry = this.getOrCreate(context);
    entry.actors.add(actorId);
    if (hasPerActorPolicy) entry.perActorPolicyOwners.add(actorId);
    if (ownsBrowser && !entry.installed && hasNetworkOrGpuPolicy(effectiveOptions)) {
      entry.installed = installContextNetworkPolicies(context, effectiveOptions!, this.recordBlocked);
    }
  }

  async detachActorContext(actorId: string, context: BrowserContext): Promise<void> {
    const entry = this.contexts.get(context);
    if (!entry) return;
    entry.actors.delete(actorId);
    entry.perActorPolicyOwners.delete(actorId);
    if (entry.actors.size === 0 && context !== this.sharedContext) {
      this.contexts.delete(context);
      if (entry.installed) {
        await entry.installed.cleanup().catch(() => undefined);
      }
    }
  }

  async waitReady(): Promise<void> {
    const readies: Array<Promise<unknown>> = [];
    for (const entry of this.contexts.values()) {
      if (entry.installed) readies.push(entry.installed.ready);
    }
    if (readies.length > 0) {
      await Promise.all(readies);
    }
  }

  async closeAll(): Promise<void> {
    const cleanups = this.takeAllCleanups();
    for (const cleanup of cleanups) {
      await cleanup().catch(() => undefined);
    }
  }

  cleanupAllFireAndForget(): void {
    for (const cleanup of this.takeAllCleanups()) {
      void cleanup().catch(() => undefined);
    }
  }

  private getOrCreate(context: BrowserContext): ContextPolicyEntry {
    let entry = this.contexts.get(context);
    if (!entry) {
      entry = { actors: new Set(), perActorPolicyOwners: new Set() };
      this.contexts.set(context, entry);
    }
    return entry;
  }

  private takeAllCleanups(): Array<() => Promise<void>> {
    const cleanups: Array<() => Promise<void>> = [];
    for (const entry of this.contexts.values()) {
      if (entry.installed) cleanups.push(entry.installed.cleanup);
    }
    this.contexts.clear();
    return cleanups;
  }
}
