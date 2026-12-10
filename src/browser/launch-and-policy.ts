import type { BrowserContext, Page, Route } from 'playwright-core';
import { BrowserError, launchError } from '../errors.js';
import { GPU_INSPECT_INIT_SCRIPT, gpuLaunchArgs } from '../gpu-lab.js';
import { publicURL } from '../observation.js';
import { assertPlaywrightCore } from '../playwright-core-version.js';
import { RedirectGuard, hasRedirectPolicy, policyDenies, type RedirectPolicy } from '../redirect-guard.js';
import { checkStorageStateFreshness, evaluateSafetyPolicy, matchesAllowedDomain, type BlockedPolicyEvent } from '../safety-policy.js';
import type { BrowserLaunchOptions, BrowserOptions } from '../types.js';

const playwrightCoreModule: string = 'playwright-core';

export interface InstalledNetworkPolicies {
  redirectGuard?: RedirectGuard;
  cleanup?: () => Promise<void>;
}

interface ManagedContextPolicyEntry {
  ready: Promise<InstalledNetworkPolicies>;
}

const managedContextPolicies = new WeakMap<BrowserContext, ManagedContextPolicyEntry>();

export function hasNetworkOrGpuPolicy(options: Omit<BrowserOptions, 'page'> | undefined): boolean {
  if (!options) return false;
  return Boolean(
    options.blockResources?.length ||
      options.allowedDomains?.length ||
      options.safetyPolicy ||
      options.gpuInspect ||
      options.gpu,
  );
}

export function getManagedContextPolicy(context: BrowserContext): Promise<InstalledNetworkPolicies> | undefined {
  return managedContextPolicies.get(context)?.ready;
}

export function installContextNetworkPolicies(
  context: BrowserContext,
  options: Omit<BrowserOptions, 'page'>,
  recordBlocked: (event: BlockedPolicyEvent) => void,
): { ready: Promise<InstalledNetworkPolicies>; cleanup: () => Promise<void> } {
  const existing = managedContextPolicies.get(context);
  if (existing) {
    return {
      ready: existing.ready,
      cleanup: async () => undefined,
    };
  }
  const ready = installPoliciesForContext(context, options, recordBlocked);
  void ready.catch(() => undefined);
  const entry: ManagedContextPolicyEntry = { ready };
  managedContextPolicies.set(context, entry);
  return {
    ready,
    cleanup: async () => {
      if (managedContextPolicies.get(context) === entry) {
        managedContextPolicies.delete(context);
      }
      const installed = await ready.catch(() => undefined);
      await installed?.cleanup?.();
    },
  };
}

export async function installNetworkPolicies(
  page: Page,
  options: BrowserOptions,
  recordBlocked: (event: BlockedPolicyEvent) => void,
): Promise<InstalledNetworkPolicies> {
  return installPoliciesForContext(page.context(), options, recordBlocked);
}

async function installPoliciesForContext(
  context: BrowserContext,
  options: Omit<BrowserOptions, 'page'>,
  recordBlocked: (event: BlockedPolicyEvent) => void,
): Promise<InstalledNetworkPolicies> {
  const blocked = new Set<string>(options.blockResources ?? []);
  const policy: RedirectPolicy = {
    allowedDomains: options.allowedDomains?.filter(Boolean) ?? [],
    safetyPolicy: options.safetyPolicy,
  };
  if (options.gpuInspect || options.gpu) {
    await context.addInitScript({ content: GPU_INSPECT_INIT_SCRIPT }).catch(() => undefined);
  }
  if (!blocked.size && !hasRedirectPolicy(policy)) return {};
  let engine = (options as Partial<BrowserLaunchOptions>).browser ?? 'this browser';
  try {
    engine = context.browser()?.browserType().name() ?? engine;
  } catch {
    engine = (options as Partial<BrowserLaunchOptions>).browser ?? 'this browser';
  }
  const redirectGuard = await RedirectGuard.install(
    context,
    policy,
    recordBlocked,
    options.allowUnverifiedRedirects === true,
    engine,
  );
  const handler = async (route: Route) => {
    const req = route.request();
    if (blocked.size && blocked.has(req.resourceType())) {
      await route.abort('blockedbyclient').catch(() => undefined);
      return;
    }
    if (redirectGuard) {
      let reqPage: Page | undefined;
      try {
        reqPage = req.frame().page();
      } catch {
        reqPage = undefined;
      }
      if (reqPage) {
        try {
          await redirectGuard.guardPage(reqPage);
        } catch (error) {
          recordBlocked({
            timestamp: new Date().toISOString(),
            method: req.method(),
            url: publicURL(req.url()),
            reason: `Redirect guard could not be installed (${error instanceof Error ? error.message : String(error)}).`,
          });
          await route.abort('blockedbyclient').catch(() => undefined);
          return;
        }
      }
    }
    const reason = policyDenies(policy, {
      url: req.url(),
      method: req.method(),
      isNavigation: req.isNavigationRequest(),
    });
    if (reason) {
      recordBlocked({
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: publicURL(req.url()),
        reason,
      });
      await route.abort('blockedbyclient').catch(() => undefined);
      return;
    }
    await route.continue().catch(() => undefined);
  };
  await context.route('**/*', handler);
  return {
    redirectGuard,
    cleanup: async () => {
      await context.unroute('**/*', handler).catch(() => undefined);
      await redirectGuard?.close();
    },
  };
}

export function validateNavigationURL(
  url: string,
  options: BrowserOptions,
  recordBlocked: (event: BlockedPolicyEvent) => void,
): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BrowserError('INVALID_URL', 'A valid HTTP(S) URL is required.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new BrowserError('INVALID_URL', 'Only HTTP(S) navigation is supported.');
  }
  if (options.allowedDomains?.length && !matchesAllowedDomain(parsed.href, options.allowedDomains)) {
    throw new BrowserError('ACTION_DENIED', `Navigation to ${parsed.hostname} is blocked by allowedDomains.`);
  }
  if (options.safetyPolicy) {
    const reason = evaluateSafetyPolicy(options.safetyPolicy, { url: parsed.href, method: 'GET', isNavigation: true });
    if (reason) {
      recordBlocked({ timestamp: new Date().toISOString(), method: 'GET', url: publicURL(parsed.href), reason });
      throw new BrowserError('ACTION_DENIED', reason);
    }
  }
  return parsed.href;
}

export async function launchBrowser<T>(
  options: BrowserLaunchOptions,
  createCore: (coreOptions: BrowserOptions, cleanup: () => Promise<void>) => Promise<T>,
): Promise<T> {
  assertPlaywrightCore();
  if ([options.userDataDir, options.cdpEndpoint, options.wsEndpoint].filter(Boolean).length > 1) {
    throw new BrowserError('CONFIG', 'Choose only one persistent profile, CDP endpoint, or WebSocket endpoint.');
  }
  const name = options.browser ?? process.env.JEV_BROWSER ?? 'chromium';
  if (!['chromium', 'firefox', 'webkit'].includes(name)) {
    throw new BrowserError('CONFIG', 'Browser must be chromium, firefox or webkit.');
  }
  const { chromium, firefox, webkit } = (await import(playwrightCoreModule)) as typeof import('playwright-core');
  const type = { chromium, firefox, webkit }[name as 'chromium' | 'firefox' | 'webkit'];
  const start = <R>(open: () => Promise<R>): Promise<R> =>
    open().catch(error => {
      throw launchError(error, name);
    });
  if (typeof options.storageState === 'string' && options.storageStateTtlMs !== undefined) {
    const check = checkStorageStateFreshness(options.storageState, options.storageStateTtlMs);
    if (!check.fresh) {
      throw new BrowserError(
        'CONFIG',
        check.exists
          ? `Saved storageState expired (age ${check.ageMs} ms > TTL ${check.ttlMs} ms): ${check.path}`
          : `Saved storageState file not found: ${check.path}`,
      );
    }
  }
  const contextOptions = {
    ...options.contextOptions,
    ...(options.storageState ? { storageState: options.storageState } : {}),
  };
  if (options.userDataDir) {
    const context = await start(() =>
      type.launchPersistentContext(options.userDataDir!, {
        ...contextOptions,
        headless: options.headless ?? true,
        ...options.launchOptions,
      }),
    );
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      return await createCore({ ...options, captureDialogs: options.captureDialogs ?? true, page }, () => context.close());
    } catch (error) {
      await context.close();
      throw error;
    }
  }
  const browser = await start(() => {
    const headers = options.cdpHeaders;
    if (options.cdpEndpoint) {
      return headers
        ? chromium.connectOverCDP({ endpointURL: options.cdpEndpoint, headers })
        : chromium.connectOverCDP(options.cdpEndpoint);
    }
    if (options.wsEndpoint) {
      return headers ? type.connect({ wsEndpoint: options.wsEndpoint, headers }) : type.connect(options.wsEndpoint);
    }
    const gpuArgs = (options.browser ?? 'chromium') === 'chromium' ? gpuLaunchArgs(options.gpu) : [];
    const mergedArgs = [...gpuArgs, ...(options.launchOptions?.args ?? [])];
    return type.launch({
      headless: options.headless ?? true,
      ...options.launchOptions,
      ...(mergedArgs.length ? { args: mergedArgs } : {}),
    });
  });
  try {
    const attached = !!(options.cdpEndpoint || options.wsEndpoint);
    const existing = attached ? browser.contexts()[0] : undefined;
    if (existing && Object.values(contextOptions).some(value => value !== undefined)) {
      throw new BrowserError(
        'CONFIG',
        'contextOptions and storageState cannot be applied to an existing browser context reached through cdpEndpoint or wsEndpoint. Remove them, or launch a new browser.',
      );
    }
    const context = existing ?? (await browser.newContext(contextOptions));
    const page = (attached && context.pages()[0]) || (await context.newPage());
    return await createCore({ ...options, captureDialogs: options.captureDialogs ?? true, page }, () => browser.close());
  } catch (error) {
    await browser.close();
    throw error;
  }
}
