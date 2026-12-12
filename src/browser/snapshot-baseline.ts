import type { Page } from 'playwright-core';
import type { OperationOptions, Snapshot } from '../types.js';
import { isRefScope } from './shared.js';

export type BaselineScopeOptions = Pick<OperationOptions, 'scope' | 'exclude'>;

/**
 * Normalizes `(scope, exclude)` into a canonical baseline key.
 * Ref-based scopes (`r…_e…_…`) are tied to a single ephemeral capture and return `undefined`
 * so they never collide with or overwrite reusable full-page or CSS-scoped baselines.
 */
export function baselineScopeKey(options: BaselineScopeOptions = {}): string | undefined {
  const rawScope = options.scope?.trim() ?? '';
  if (rawScope && isRefScope(rawScope)) return undefined;
  const exclude = [...new Set((options.exclude ?? []).map(s => s.trim()).filter(Boolean))].sort();
  return JSON.stringify({ scope: rawScope, exclude });
}

/**
 * Isolates snapshot diff baselines per Playwright `Page` and normalized `(scope, exclude)` key.
 * Backed by a `WeakMap` so closed tabs garbage-collect automatically without manual cleanup.
 */
export class SnapshotBaselineStore {
  private readonly pages = new WeakMap<Page, Map<string, Snapshot>>();

  get(page: Page, options: BaselineScopeOptions = {}): Snapshot | undefined {
    const key = baselineScopeKey(options);
    if (key === undefined) return undefined;
    return this.pages.get(page)?.get(key);
  }

  set(page: Page, options: BaselineScopeOptions, snapshot: Snapshot): void {
    const key = baselineScopeKey(options);
    if (key === undefined) return;
    let scoped = this.pages.get(page);
    if (!scoped) {
      scoped = new Map<string, Snapshot>();
      this.pages.set(page, scoped);
    }
    scoped.set(key, snapshot);
  }
}
