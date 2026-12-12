import { AsyncLocalStorage } from 'node:async_hooks';
import type { Page } from 'playwright-core';
import { JevBrowser } from '../browser.js';
import { setPageSelectionGuard } from '../browser/hosts.js';
import { BrowserError } from '../errors.js';
import type { ActorSession } from './actor-pool-types.js';

export interface ActorSessionRecord extends ActorSession {
  readonly extraPages: Set<Page>;
  readonly detachGuards: () => void;
}

export class ActorAllocationTracker {
  private readonly activeAllocations = new AsyncLocalStorage<ReadonlySet<string>>();

  assertNotReentrant(actorId: string): void {
    const active = this.activeAllocations.getStore();
    if (active?.has(actorId)) {
      throw new BrowserError(
        'CONFIG',
        `Re-entrant acquire("${actorId}") inside onActorCreated is not allowed; use the session passed to onActorCreated instead.`,
      );
    }
  }

  run<T>(actorId: string, fn: () => Promise<T> | T): Promise<T> | T {
    const current = this.activeAllocations.getStore();
    const next = new Set(current);
    next.add(actorId);
    return this.activeAllocations.run(next, fn);
  }
}

export function validateActorId(actorId: string): string {
  if (typeof actorId !== 'string' || actorId.trim().length === 0) {
    throw new BrowserError('INVALID_ARGUMENT', 'Actor ID must be a non-empty string.');
  }
  return actorId;
}

export function extractActorFromParam(param: unknown): string | undefined {
  if (!param || typeof param !== 'object' || Array.isArray(param)) return undefined;
  const candidate = (param as Record<string, unknown>).actor;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : undefined;
}

export function createPinnedSessionRecord(
  actorId: string,
  browser: JevBrowser,
  page: Page,
  owned: ActorSessionRecord['owned'],
  pageToActor: Map<Page, string>,
): ActorSessionRecord {
  const baseRecord: Omit<ActorSessionRecord, 'detachGuards'> = {
    actorId,
    browser,
    page,
    context: page.context(),
    owned,
    extraPages: new Set<Page>(),
  };
  return {
    ...baseRecord,
    detachGuards: bindSessionGuards(baseRecord, pageToActor),
  };
}

export function assertTargetOpen(actorId: string, target: Page | JevBrowser): void {
  if (target instanceof JevBrowser) {
    if (target.isClosed) {
      throw new BrowserError('CLOSED', `The JevBrowser bound to actor "${actorId}" is closed.`);
    }
    if (target.page.isClosed()) {
      throw new BrowserError('TAB_CLOSED', `The Page bound to actor "${actorId}" is closed.`);
    }
    return;
  }
  if (target.isClosed()) {
    throw new BrowserError('TAB_CLOSED', `The Page bound to actor "${actorId}" is closed.`);
  }
}

export function assertSessionOpen(actorId: string, session: ActorSession): void {
  if (session.browser.isClosed) {
    throw new BrowserError('CLOSED', `The JevBrowser bound to actor "${actorId}" is closed.`);
  }
  if (session.page.isClosed()) {
    throw new BrowserError('TAB_CLOSED', `The Page bound to actor "${actorId}" is closed.`);
  }
}

export function bindSessionGuards(
  record: Omit<ActorSessionRecord, 'detachGuards'>,
  pageToActor: Map<Page, string>,
): () => void {
  const closeListeners = new Map<Page, () => void>();
  const popupListeners = new Map<Page, (popup: Page) => void>();

  const detachPopup = (source: Page) => {
    const listener = popupListeners.get(source);
    if (listener) {
      source.off('popup', listener);
      popupListeners.delete(source);
    }
  };

  const trackExtraPage = (extra: Page) => {
    if (extra === record.page || record.extraPages.has(extra)) return;
    record.extraPages.add(extra);
    pageToActor.set(extra, record.actorId);
    const onClose = () => {
      record.extraPages.delete(extra);
      if (pageToActor.get(extra) === record.actorId) pageToActor.delete(extra);
      closeListeners.delete(extra);
      detachPopup(extra);
    };
    extra.on('close', onClose);
    closeListeners.set(extra, onClose);
    attachPopup(extra);
  };

  const attachPopup = (source: Page) => {
    if (popupListeners.has(source)) return;
    const onPopup = (popup: Page) => {
      trackExtraPage(popup);
    };
    source.on('popup', onPopup);
    popupListeners.set(source, onPopup);
  };

  attachPopup(record.page);

  setPageSelectionGuard(record.browser, {
    assertCanSelect: page => {
      if (page === record.page || record.extraPages.has(page)) return;
      const owner = pageToActor.get(page);
      const detail = owner ? `Page is owned by actor "${owner}"` : 'Page is not owned by this actor';
      throw new BrowserError(
        'ACTION_DENIED',
        `Actor "${record.actorId}" is pinned to its own pages and cannot select another tab (${detail}).`,
      );
    },
    onPageCreated: page => {
      trackExtraPage(page);
    },
  });

  return () => {
    setPageSelectionGuard(record.browser, undefined);
    for (const [source, listener] of popupListeners) {
      source.off('popup', listener);
    }
    popupListeners.clear();
    for (const [extra, listener] of closeListeners) {
      extra.off('close', listener);
    }
    closeListeners.clear();
  };
}

export function removeSessionPages(record: ActorSessionRecord, pageToActor: Map<Page, string>): void {
  if (pageToActor.get(record.page) === record.actorId) {
    pageToActor.delete(record.page);
  }
  for (const extra of record.extraPages) {
    if (pageToActor.get(extra) === record.actorId) {
      pageToActor.delete(extra);
    }
  }
}

export async function closeSessionResources(record: ActorSessionRecord): Promise<void> {
  record.detachGuards();
  const extraPages = [...record.extraPages];
  record.extraPages.clear();

  if (record.owned.browser) {
    await record.browser.close().catch(() => undefined);
  }
  if (record.owned.context) {
    await record.context.close().catch(() => undefined);
    return;
  }
  if (record.owned.browser || record.owned.page) {
    for (const extra of extraPages) {
      await extra.close().catch(() => undefined);
    }
  }
  if (record.owned.page) {
    await record.page.close().catch(() => undefined);
  }
}
