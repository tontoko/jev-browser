import type { BrowserContext, Page, Route } from 'playwright-core';
import { BrowserError } from '../errors.js';
import { GPU_INSPECT_INIT_SCRIPT } from '../gpu-lab.js';
import { publicURL } from '../observation.js';
import { RedirectGuard, hasRedirectPolicy, policyDenies, type RedirectPolicy } from '../redirect-guard.js';
import { evaluateSafetyPolicy, matchesAllowedDomain, type BlockedPolicyEvent } from '../safety-policy-core.js';
import type { BrowserLaunchOptions, BrowserOptions } from '../types.js';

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
