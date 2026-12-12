import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import { BrowserError } from './errors.js';
import { publicURL } from './observation.js';
import { evaluateSafetyPolicy, type BlockedPolicyEvent, type SafetyPolicy } from './safety-policy-core.js';
import { evaluateOriginPolicy } from './url-policy.js';

/** The two policies a redirect hop can bypass: a hostname allowlist and the URL and request rules of a SafetyPolicy. */
export interface RedirectPolicy {
  allowedDomains: readonly string[];
  safetyPolicy?: SafetyPolicy;
}
type Checked = { url: string; method: string; isNavigation: boolean };
interface PausedRequest {
  requestId: string;
  request: { url: string; method: string };
  resourceType: string;
  redirectedRequestId?: string;
  frameId?: string;
}
interface TargetInfo {
  targetId: string;
  type: string;
  browserContextId?: string;
}
interface BrowserWithCdp {
  newBrowserCDPSession?: () => Promise<CDPSession>;
}

/** Whether either policy is configured. */
export function hasRedirectPolicy(policy: RedirectPolicy): boolean {
  return policy.allowedDomains.length > 0 || !!policy.safetyPolicy;
}

/**
 * Why the policy denies a request or a redirect hop, or undefined when it allows it.
 * A hop is judged exactly like the request it becomes: allowlists fail closed on navigations and protect
 * subresources against private/local/metadata SSRF (or confine all subresources when enforceSubresourceOrigins is true).
 */
export function policyDenies(policy: RedirectPolicy, request: Checked): string | undefined {
  if (policy.allowedDomains.length) {
    const originReason = evaluateOriginPolicy(request.url, policy.allowedDomains, {
      isNavigation: request.isNavigation,
      enforceSubresourceOrigins: policy.safetyPolicy?.enforceSubresourceOrigins === true,
      label: 'allowedDomains',
    });
    if (originReason) return originReason;
  }
  return policy.safetyPolicy ? evaluateSafetyPolicy(policy.safetyPolicy, request) : undefined;
}

/**
 * Checks every HTTP redirect hop of a Chromium context before it leaves the browser.
 *
 * Playwright's route() sees a request but never the hop its 302/307 answer leads to. Chromium reports every
 * redirected request to each CDP session that enabled `Fetch`, marked with `redirectedRequestId`; Playwright
 * continues those events itself instead of routing them.
 *
 * When a browser-level CDP session is available on Chromium, `Fetch.enable` is installed at the browser level
 * alongside `Target.setDiscoverTargets` scoped to the guarded context's `browserContextId`, so popup
 * first-navigation 302 chains are inspected before leaving the browser without waiting for `context.on('page')`.
 * Otherwise (e.g. non-browser-CDP mocks), it falls back to per-page CDP sessions.
 */
export class RedirectGuard {
  private readonly sessions = new Map<CDPSession, Page>();
  private readonly guarded = new Map<Page, Promise<void>>();
  private readonly targetContexts = new Map<string, string | undefined>();
  private browserSession?: CDPSession;
  private browserContextId?: string;
  private hasResolvedContextId = false;
  private resolvingContextId?: Promise<void>;
  private closed = false;
  private constructor(
    private readonly context: BrowserContext,
    private readonly policy: RedirectPolicy,
    private readonly onBlocked: (event: BlockedPolicyEvent) => void,
  ) {}

  /**
   * Guards every page of the context. An engine that cannot pause redirect hops fails closed with `CONFIG`, unless
   * the caller accepts unverified redirects, in which case nothing is installed and route() alone applies the policy.
   */
  static async install(
    context: BrowserContext,
    policy: RedirectPolicy,
    onBlocked: (event: BlockedPolicyEvent) => void,
    acceptUnverified: boolean,
    engine: string,
  ): Promise<RedirectGuard | undefined> {
    if (!hasRedirectPolicy(policy)) return undefined;
    if (context.pages().length === 0 && engine !== 'chromium') {
      if (acceptUnverified) return undefined;
      const configured = [
        ...(policy.allowedDomains.length ? ['allowedDomains'] : []),
        ...(policy.safetyPolicy ? ['safetyPolicy'] : []),
      ].join(' and ');
      throw new BrowserError(
        'CONFIG',
        `${configured} cannot check HTTP redirect hops on ${engine}: this browser cannot pause them, so a redirect from an allowed page could reach a blocked URL unverified. Use chromium, or set allowUnverifiedRedirects: true (CLI --allow-unverified-redirects) to accept that.`,
      );
    }
    const guard = new RedirectGuard(context, policy, onBlocked);
    try {
      let browser: BrowserWithCdp | null = null;
      try {
        browser = (typeof context.browser === 'function' ? context.browser() : null) as BrowserWithCdp | null;
      } catch {
        browser = null;
      }
      if (typeof browser?.newBrowserCDPSession === 'function') {
        await guard.attachBrowserSession(() => browser!.newBrowserCDPSession!());
      }
      for (const page of context.pages()) await guard.guardPage(page);
    } catch (error) {
      await guard.close();
      if (acceptUnverified) return undefined;
      const configured = [
        ...(policy.allowedDomains.length ? ['allowedDomains'] : []),
        ...(policy.safetyPolicy ? ['safetyPolicy'] : []),
      ].join(' and ');
      throw new BrowserError(
        'CONFIG',
        `${configured} cannot check HTTP redirect hops on ${engine}: this browser cannot pause them, so a redirect from an allowed page could reach a blocked URL unverified. Use chromium, or set allowUnverifiedRedirects: true (CLI --allow-unverified-redirects) to accept that.`,
        { cause: error },
      );
    }
    context.on('page', guard.onPage);
    return guard;
  }

  private readonly onPage = (page: Page): void => {
    void this.guardPage(page).catch(() => undefined);
  };

  private async attachBrowserSession(openSession: () => Promise<CDPSession>): Promise<void> {
    const session = await openSession();
    try {
      session.on('Target.targetCreated', (event: { targetInfo?: TargetInfo }) => {
        if (event.targetInfo?.targetId) {
          this.targetContexts.set(event.targetInfo.targetId, event.targetInfo.browserContextId);
        }
      });
      session.on('Target.targetInfoChanged', (event: { targetInfo?: TargetInfo }) => {
        if (event.targetInfo?.targetId) {
          this.targetContexts.set(event.targetInfo.targetId, event.targetInfo.browserContextId);
        }
      });
      session.on('Target.targetDestroyed', (event: { targetId?: string }) => {
        if (event.targetId) this.targetContexts.delete(event.targetId);
      });
      session.on('Fetch.requestPaused', this.onRequestPaused(session, true));
      await session.send('Target.setDiscoverTargets', { discover: true });
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    } catch (error) {
      await session.send('Fetch.disable').catch(() => undefined);
      await session.send('Target.setDiscoverTargets', { discover: false }).catch(() => undefined);
      await session.detach().catch(() => undefined);
      throw error;
    }
    this.browserSession = session;
  }

  private resolveBrowserContextId(page: Page): Promise<void> {
    if (this.hasResolvedContextId || this.closed || page.isClosed()) return Promise.resolve();
    if (this.resolvingContextId) return this.resolvingContextId;
    const pending = (async () => {
      const session = await this.context.newCDPSession(page);
      try {
        const info = (await session.send('Target.getTargetInfo')) as { targetInfo?: TargetInfo } | undefined;
        if (info?.targetInfo) {
          this.browserContextId = info.targetInfo.browserContextId;
          this.hasResolvedContextId = true;
        }
      } finally {
        await session.detach().catch(() => undefined);
      }
    })().finally(() => {
      this.resolvingContextId = undefined;
    });
    this.resolvingContextId = pending;
    return pending;
  }

  /** Whether browser-level CDP Fetch interception is active for new popup targets before their frame exists. */
  get hasBrowserInterception(): boolean {
    return this.browserSession !== undefined;
  }

  /** Resolves once the page's redirect hops are checked. A page that already is, or is being, guarded returns the same promise. */
  guardPage(page: Page): Promise<void> {
    if (this.closed || page.isClosed()) return Promise.resolve();
    if (this.browserSession) {
      return this.resolveBrowserContextId(page);
    }
    const pending = this.guarded.get(page);
    if (pending) return pending;
    const installed = this.attach(page).catch(error => {
      this.guarded.delete(page);
      throw error;
    });
    this.guarded.set(page, installed);
    return installed;
  }

  private async attach(page: Page): Promise<void> {
    const session = await this.context.newCDPSession(page);
    try {
      session.on('Fetch.requestPaused', this.onRequestPaused(session, false));
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    } catch (error) {
      await session.detach().catch(() => undefined);
      throw error;
    }
    this.sessions.set(session, page);
    page.once('close', () => {
      this.sessions.delete(session);
      this.guarded.delete(page);
    });
  }

  private onRequestPaused(session: CDPSession, isBrowserSession: boolean): (event: PausedRequest) => void {
    return event => {
      // Only a request that a redirect leads to (`redirectedRequestId`) is judged here; the request itself went through route().
      if (event.redirectedRequestId === undefined) {
        void session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
        return;
      }
      if (
        isBrowserSession &&
        this.hasResolvedContextId &&
        event.frameId &&
        this.targetContexts.has(event.frameId) &&
        this.targetContexts.get(event.frameId) !== this.browserContextId
      ) {
        void session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
        return;
      }
      const block = (reason: string): void => {
        this.onBlocked({
          timestamp: new Date().toISOString(),
          method: event.request.method,
          url: publicURL(event.request.url),
          reason,
        });
        void session
          .send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
          .catch(() => undefined);
      };
      let reason: string | undefined;
      try {
        reason = policyDenies(this.policy, {
          url: event.request.url,
          method: event.request.method,
          isNavigation: event.resourceType === 'Document',
        });
      } catch (error) {
        block(`Redirect hop could not be evaluated (${error instanceof Error ? error.message : String(error)}).`);
        return;
      }
      if (reason === undefined) {
        void session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
      } else {
        block(`Redirect hop: ${reason}`);
      }
    };
  }

  /** Stops checking redirect hops. Safe to call more than once. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.context.off('page', this.onPage);
    const browserSession = this.browserSession;
    this.browserSession = undefined;
    this.targetContexts.clear();
    const sessions = [...this.sessions.keys()];
    this.sessions.clear();
    this.guarded.clear();
    if (browserSession) {
      await browserSession.send('Fetch.disable').catch(() => undefined);
      await browserSession.send('Target.setDiscoverTargets', { discover: false }).catch(() => undefined);
      await browserSession.detach().catch(() => undefined);
    }
    for (const session of sessions) {
      // Fetch.disable resumes whatever the session still pauses; the session of a page that already closed refuses to detach.
      await session.send('Fetch.disable').catch(() => undefined);
      await session.detach().catch(() => undefined);
    }
  }
}
