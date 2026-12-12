import type { ConsoleMessage, Page, Response } from 'playwright-core';
import { BrowserError } from '../errors.js';
import { publicURL } from '../observation.js';
import { policyDenies, type RedirectPolicy } from '../redirect-guard.js';
import type { BlockedPolicyEvent } from '../safety-policy-core.js';
import type { BrowserOptions } from '../types.js';

export interface ActivePageListenerBinder {
  sync(page: Page): void;
  detachAll(): void;
}

/**
 * Enforces configured `allowedDomains` and `safetyPolicy` origin/URL rules before selecting a tab.
 * Blank initial tabs (`about:blank` / empty URL) are permitted so `tabs new` can open and navigate.
 */
export function assertTabAllowedByPolicy(
  page: Page,
  options: Pick<BrowserOptions, 'allowedDomains' | 'safetyPolicy'>,
  recordBlocked: (event: BlockedPolicyEvent) => void,
): void {
  const url = page.url();
  if (!url || url === 'about:blank') return;
  const policy: RedirectPolicy = {
    allowedDomains: options.allowedDomains?.filter(Boolean) ?? [],
    safetyPolicy: options.safetyPolicy,
  };
  const reason = policyDenies(policy, { url, method: 'GET', isNavigation: true });
  if (reason) {
    recordBlocked({
      timestamp: new Date().toISOString(),
      method: 'GET',
      url: publicURL(url),
      reason,
    });
    throw new BrowserError('ACTION_DENIED', reason);
  }
}

/**
 * Keeps per-page `response` and `console` listeners bound to the currently active `Page`
 * across tab switches and detaches from the exact `Page` instances they were attached to.
 */
export function createActivePageListenerBinder(handlers: {
  onResponse?: (response: Response) => void;
  onConsole: (msg: ConsoleMessage) => void;
}): ActivePageListenerBinder {
  let boundPage: Page | undefined;
  const attached = new Set<Page>();

  const detach = (page: Page): void => {
    if (!attached.delete(page)) return;
    if (handlers.onResponse) page.off('response', handlers.onResponse);
    page.off('console', handlers.onConsole);
  };

  return {
    sync(nextPage: Page): void {
      if (boundPage === nextPage) return;
      if (boundPage) detach(boundPage);
      if (nextPage.isClosed()) {
        boundPage = undefined;
        return;
      }
      if (handlers.onResponse) nextPage.on('response', handlers.onResponse);
      nextPage.on('console', handlers.onConsole);
      attached.add(nextPage);
      boundPage = nextPage;
    },
    detachAll(): void {
      for (const page of [...attached]) detach(page);
      boundPage = undefined;
    },
  };
}
