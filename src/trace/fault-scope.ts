import type { BrowserContext, Page, Request, Route } from 'playwright-core';
import type { JevBrowser } from '../browser.js';
import { BrowserError } from '../errors.js';
import { redactString } from '../redact.js';

export type RouteUrlMatcher = string | RegExp | ((url: URL) => boolean);
export type RouteHandler = (route: Route, request: Request) => Promise<void> | void;

export interface NativeRouteInstallCommand {
  readonly action: 'fulfill' | 'abort';
  readonly pattern: string;
  readonly status?: number;
  readonly body?: string;
  readonly contentType?: string;
}

export interface FaultCleanupError {
  readonly index: number;
  readonly label: string;
  readonly message: string;
}

export interface FaultCleanupResult {
  readonly status: 'clean' | 'partial-error';
  readonly total: number;
  readonly cleaned: number;
  readonly errors: readonly FaultCleanupError[];
  readonly durationMs: number;
}

export interface FaultScope {
  readonly size: number;
  readonly disposed: boolean;
  routePage(page: Page, url: RouteUrlMatcher, handler: RouteHandler, options?: { times?: number }): Promise<void>;
  routeContext(context: BrowserContext, url: RouteUrlMatcher, handler: RouteHandler, options?: { times?: number }): Promise<void>;
  routeNative(browser: JevBrowser, command: NativeRouteInstallCommand): Promise<void>;
  addDisposer(disposer: () => Promise<void> | void, label?: string): void;
  dispose(): Promise<FaultCleanupResult>;
}

interface RegisteredDisposer {
  readonly label: string;
  readonly dispose: () => Promise<void> | void;
}

function describeUrlMatcher(url: RouteUrlMatcher): string {
  if (typeof url === 'string') return url;
  if (url instanceof RegExp) return url.toString();
  return '[predicate]';
}

/**
 * Scoped fault lifecycle manager.
 * Every route and custom disposer is recorded on a LIFO stack and torn down in reverse order.
 */
export class TraceFaultScope implements FaultScope {
  private readonly stack: RegisteredDisposer[] = [];
  private isDisposed = false;
  private disposePromise?: Promise<FaultCleanupResult>;

  get size(): number {
    return this.stack.length;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  private assertOpen(): void {
    if (this.isDisposed) {
      throw new BrowserError('CLOSED', 'FaultScope has already been disposed and cannot accept new faults.');
    }
  }

  async routePage(
    page: Page,
    url: RouteUrlMatcher,
    handler: RouteHandler,
    options?: { times?: number },
  ): Promise<void> {
    this.assertOpen();
    await page.route(url, handler, options);
    const label = `page.unroute(${describeUrlMatcher(url)})`;
    if (this.isDisposed) {
      await page.unroute(url, handler);
      throw new BrowserError('CLOSED', 'FaultScope was disposed while installing a page route.');
    }
    this.stack.push({
      label,
      dispose: async () => {
        await page.unroute(url, handler);
      },
    });
  }

  async routeContext(
    context: BrowserContext,
    url: RouteUrlMatcher,
    handler: RouteHandler,
    options?: { times?: number },
  ): Promise<void> {
    this.assertOpen();
    await context.route(url, handler, options);
    const label = `context.unroute(${describeUrlMatcher(url)})`;
    if (this.isDisposed) {
      await context.unroute(url, handler);
      throw new BrowserError('CLOSED', 'FaultScope was disposed while installing a context route.');
    }
    this.stack.push({
      label,
      dispose: async () => {
        await context.unroute(url, handler);
      },
    });
  }

  async routeNative(browser: JevBrowser, command: NativeRouteInstallCommand): Promise<void> {
    this.assertOpen();
    if (command.action !== 'fulfill' && command.action !== 'abort') {
      throw new BrowserError('INVALID_ARGUMENT', 'routeNative requires action "fulfill" or "abort".');
    }
    await browser.native({ command: 'route', ...command });
    const pattern = command.pattern;
    const label = `native.route.remove(${pattern})`;
    if (this.isDisposed) {
      await browser.native({ command: 'route', action: 'remove', pattern });
      throw new BrowserError('CLOSED', 'FaultScope was disposed while installing a native route.');
    }
    this.stack.push({
      label,
      dispose: async () => {
        await browser.native({ command: 'route', action: 'remove', pattern });
      },
    });
  }

  addDisposer(disposer: () => Promise<void> | void, label = 'disposer'): void {
    this.assertOpen();
    if (typeof disposer !== 'function') {
      throw new BrowserError('INVALID_ARGUMENT', 'FaultScope disposer must be a function.');
    }
    this.stack.push({ label, dispose: disposer });
  }

  dispose(): Promise<FaultCleanupResult> {
    if (this.disposePromise) return this.disposePromise;
    this.isDisposed = true;
    this.disposePromise = this.runDispose();
    return this.disposePromise;
  }

  private async runDispose(): Promise<FaultCleanupResult> {
    const started = performance.now();
    const total = this.stack.length;
    const errors: FaultCleanupError[] = [];
    let cleaned = 0;

    for (let i = total - 1; i >= 0; i -= 1) {
      const entry = this.stack[i];
      if (!entry) continue;
      try {
        await entry.dispose();
        cleaned += 1;
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        errors.push({
          index: i,
          label: redactString(entry.label),
          message: redactString(raw),
        });
      }
    }

    this.stack.length = 0;
    const durationMs = Math.max(0, Math.round(performance.now() - started));
    return {
      status: errors.length === 0 ? 'clean' : 'partial-error',
      total,
      cleaned,
      errors,
      durationMs,
    };
  }
}

export function createFaultScope(): TraceFaultScope {
  return new TraceFaultScope();
}
