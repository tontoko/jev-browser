import type { BrowserContextOptions } from 'playwright-core';
import type {
  ActorBrowserOptions,
  ActorSessionPoolOptions,
  IsolatedContextActorPoolOptions,
} from './actor-pool-types.js';

const SENSITIVE_OPTION_KEY_RE =
  /^(?:apiKey|headers|baseURL|vision|judge|cdpHeaders|cdpEndpoint|wsEndpoint|storageState|contextOptions|extraHTTPHeaders|httpCredentials|proxy)$|(?:api_?key|secret|password|passwd|token|auth|cookie|credential|header|private_?key)/i;

export interface ActorPoolCredentials {
  readonly browserOptions?: ActorBrowserOptions;
  readonly actorOptions?: Readonly<Record<string, ActorBrowserOptions>>;
  readonly contextOptions?: BrowserContextOptions;
  readonly actorContextOptions?: Readonly<Record<string, BrowserContextOptions>>;
}

export interface SanitizedPoolOptionsResult {
  readonly publicOptions: ActorSessionPoolOptions;
  readonly credentials: ActorPoolCredentials;
}

function ownRecordValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function splitOptionsObject<T extends object>(
  input: T | undefined,
): { readonly sanitized?: T; readonly sensitive?: T } {
  if (!input) return {};
  const sanitized: Record<string, unknown> = {};
  const sensitive: Record<string, unknown> = {};
  let hasSanitized = false;
  let hasSensitive = false;

  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    const target = SENSITIVE_OPTION_KEY_RE.test(key) ? sensitive : sanitized;
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    if (target === sensitive) hasSensitive = true;
    else hasSanitized = true;
  }

  return {
    ...(hasSanitized ? { sanitized: sanitized as T } : {}),
    ...(hasSensitive ? { sensitive: sensitive as T } : {}),
  };
}

function splitActorMap<T extends object>(
  input: Readonly<Record<string, T>> | undefined,
): { readonly sanitized?: Record<string, T>; readonly sensitive?: Record<string, T> } {
  if (!input) return {};
  const sanitized: Record<string, T> = {};
  const sensitive: Record<string, T> = {};
  let hasSanitized = false;
  let hasSensitive = false;

  for (const [actorId, options] of Object.entries(input)) {
    const split = splitOptionsObject(options);
    if (split.sanitized) {
      Object.defineProperty(sanitized, actorId, {
        value: split.sanitized,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      hasSanitized = true;
    }
    if (split.sensitive) {
      Object.defineProperty(sensitive, actorId, {
        value: split.sensitive,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      hasSensitive = true;
    }
  }

  return {
    ...(hasSanitized ? { sanitized } : {}),
    ...(hasSensitive ? { sensitive } : {}),
  };
}

/**
 * Splits ActorSessionPoolOptions into non-secret public metadata and a private credential bundle
 * suitable for storage in a JS `#credentials` private field.
 */
export function sanitizePoolOptions(options: ActorSessionPoolOptions): SanitizedPoolOptionsResult {
  const browserSplit = splitOptionsObject(options.browserOptions);

  if (options.mode === 'single') {
    const { browserOptions: _ignored, ...rest } = options;
    return {
      publicOptions: {
        ...rest,
        ...(browserSplit.sanitized ? { browserOptions: browserSplit.sanitized } : {}),
      },
      credentials: {
        ...(browserSplit.sensitive ? { browserOptions: browserSplit.sensitive } : {}),
      },
    };
  }

  const actorSplit = splitActorMap(options.actorOptions);

  if (options.mode === 'isolated-context') {
    const contextSplit = splitOptionsObject(options.contextOptions);
    const actorContextSplit = splitActorMap(options.actorContextOptions);
    const {
      browserOptions: _ignoredBrowser,
      actorOptions: _ignoredActors,
      contextOptions: _ignoredCtx,
      actorContextOptions: _ignoredActorCtx,
      ...rest
    } = options;
    return {
      publicOptions: {
        ...rest,
        ...(browserSplit.sanitized ? { browserOptions: browserSplit.sanitized } : {}),
        ...(actorSplit.sanitized ? { actorOptions: actorSplit.sanitized } : {}),
        ...(contextSplit.sanitized ? { contextOptions: contextSplit.sanitized } : {}),
        ...(actorContextSplit.sanitized ? { actorContextOptions: actorContextSplit.sanitized } : {}),
      },
      credentials: {
        ...(browserSplit.sensitive ? { browserOptions: browserSplit.sensitive } : {}),
        ...(actorSplit.sensitive ? { actorOptions: actorSplit.sensitive } : {}),
        ...(contextSplit.sensitive ? { contextOptions: contextSplit.sensitive } : {}),
        ...(actorContextSplit.sensitive ? { actorContextOptions: actorContextSplit.sensitive } : {}),
      },
    };
  }

  const { browserOptions: _ignoredBrowser, actorOptions: _ignoredActors, ...rest } = options;
  return {
    publicOptions: {
      ...rest,
      ...(browserSplit.sanitized ? { browserOptions: browserSplit.sanitized } : {}),
      ...(actorSplit.sanitized ? { actorOptions: actorSplit.sanitized } : {}),
    },
    credentials: {
      ...(browserSplit.sensitive ? { browserOptions: browserSplit.sensitive } : {}),
      ...(actorSplit.sensitive ? { actorOptions: actorSplit.sensitive } : {}),
    },
  };
}

/** Recombines sanitized metadata, private credentials, and optional per-call overrides for an actor's JevBrowser. */
export function mergeActorBrowserOptions(
  publicOptions: ActorSessionPoolOptions,
  credentials: ActorPoolCredentials,
  actorId: string,
  override?: ActorBrowserOptions,
): ActorBrowserOptions {
  const publicPerActor =
    publicOptions.mode === 'single' ? undefined : ownRecordValue(publicOptions.actorOptions, actorId);
  const secretPerActor = ownRecordValue(credentials.actorOptions, actorId);
  return {
    ...publicOptions.browserOptions,
    ...credentials.browserOptions,
    ...publicPerActor,
    ...secretPerActor,
    ...override,
  };
}

/** Recombines sanitized metadata and private credentials for an isolated actor's BrowserContextOptions. */
export function mergeActorContextOptions(
  publicOptions: IsolatedContextActorPoolOptions,
  credentials: ActorPoolCredentials,
  actorId: string,
): BrowserContextOptions {
  return {
    ...publicOptions.contextOptions,
    ...credentials.contextOptions,
    ...ownRecordValue(publicOptions.actorContextOptions, actorId),
    ...ownRecordValue(credentials.actorContextOptions, actorId),
  };
}
