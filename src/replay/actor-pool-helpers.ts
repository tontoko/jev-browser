import type { BrowserContext, BrowserContextOptions, Page } from 'playwright-core';
import { JevBrowser } from '../browser.js';
import { hasNetworkOrGpuPolicy } from '../browser/launch-and-policy.js';
import { BrowserError } from '../errors.js';
import type {
  ActorBrowserOptions,
  ActorSession,
  IsolatedContextActorPoolOptions,
  SharedContextActorPoolOptions,
} from './actor-pool-types.js';

export interface ActorSessionRecord extends ActorSession {
  readonly owned: {
    readonly browser: boolean;
    readonly page: boolean;
    readonly context: boolean;
  };
}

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

export function validateSharedContextActorOptions(
  actorOptions: Readonly<Record<string, ActorBrowserOptions>> | undefined,
): void {
  if (!actorOptions) return;
  for (const [id, override] of Object.entries(actorOptions)) {
    if (hasNetworkOrGpuPolicy(override)) {
      throw new BrowserError(
        'CONFIG',
        `Actor "${id}" cannot specify per-actor network or GPU policies in shared-context mode; configure shared policies via browserOptions or use isolated-context mode.`,
      );
    }
  }
}

export function collectSharedFixedActorContexts(
  entries: Array<[string, Page | JevBrowser]>,
  actorOptions: Readonly<Record<string, ActorBrowserOptions>> | undefined,
): BrowserContext[] {
  const wrappedPagesByContext = new Map<BrowserContext, string[]>();
  for (const [id, target] of entries) {
    if (isJevBrowser(target)) continue;
    const context = target.context();
    const list = wrappedPagesByContext.get(context);
    if (list) list.push(id);
    else wrappedPagesByContext.set(context, [id]);
  }
  const sharedContexts: BrowserContext[] = [];
  for (const [context, actorIds] of wrappedPagesByContext) {
    if (actorIds.length < 2) continue;
    for (const id of actorIds) {
      const perActor = actorOptions && Object.hasOwn(actorOptions, id) ? actorOptions[id] : undefined;
      if (hasNetworkOrGpuPolicy(perActor)) {
        throw new BrowserError(
          'CONFIG',
          `Actor "${id}" shares a BrowserContext with other fixed actors and cannot specify per-actor network or GPU policies; configure shared policies via browserOptions.`,
        );
      }
    }
    sharedContexts.push(context);
  }
  return sharedContexts;
}

export async function allocatePoolActor(params: {
  readonly actorId: string;
  readonly options: SharedContextActorPoolOptions | IsolatedContextActorPoolOptions;
  readonly browserOptions: ActorBrowserOptions;
  readonly isClosed: () => boolean;
}): Promise<ActorSessionRecord> {
  const { actorId, options, browserOptions, isClosed } = params;
  const ownsContext = options.mode === 'isolated-context';
  let context: BrowserContext;
  if (options.mode === 'isolated-context') {
    const perActorCtx =
      options.actorContextOptions && Object.hasOwn(options.actorContextOptions, actorId)
        ? options.actorContextOptions[actorId]
        : undefined;
    const contextOptions: BrowserContextOptions = {
      ...options.contextOptions,
      ...perActorCtx,
    };
    context = await options.browser.newContext(contextOptions);
  } else {
    context = options.context;
  }

  let page: Page | undefined;
  let browser: JevBrowser | undefined;
  try {
    if (isClosed()) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    page = await context.newPage();
    if (isClosed()) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    browser = new JevBrowser({ ...browserOptions, page });
    const record: ActorSessionRecord = {
      actorId,
      browser,
      page,
      context,
      owned: { browser: true, page: true, context: ownsContext },
    };
    if (options.onActorCreated) {
      await options.onActorCreated(record);
    }
    if (isClosed()) {
      throw new BrowserError('CLOSED', 'This actor session pool is closed.');
    }
    return record;
  } catch (error) {
    await browser?.close().catch(() => undefined);
    if (ownsContext) {
      await context.close().catch(() => undefined);
    } else {
      await page?.close().catch(() => undefined);
    }
    throw error;
  }
}
