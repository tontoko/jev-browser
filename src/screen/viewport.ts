import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { BrowserError } from '../errors.js';
import type { OperationContext } from '../types.js';

export type ViewportGeometry = {
  width: number;
  height: number;
  scale: number;
  offsetX: number;
  offsetY: number;
  scrollX: number;
  scrollY: number;
};

// A wheel scrolls asynchronously, sometimes animated across frames by the browser or the page.
// Capture waits for scroll events to stop for two animation frames, or for none to start, within a cap.
const scroll = { key: 'jev-browser.screen.scroll', quietFrames: 2, idleMs: 200, capMs: 1_500 };
type ScrollWatch = { events: number; seen: number; quiet: number; start: number; stop: () => void };

export const dimensionsEqual = (a: ReturnType<Page['viewportSize']>, b: ReturnType<Page['viewportSize']>) =>
  a === null || b === null ? a === b : a.width === b.width && a.height === b.height;

export const imageSize = (png: Buffer) => ({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });

// Chromium refuses Page.captureScreenshot with "Unable to capture screenshot" while the page has no compositor frame yet,
// e.g. a fresh or just-committed document on a loaded machine. The refusal is transient, so the screenshot is asked
// for again after a short, growing pause until the operation budget or signal ends the wait.
const noFrameYet = (error: unknown) => error instanceof Error && error.message.includes('Unable to capture screenshot');

export async function screenshot(page: Page, operation: () => OperationContext, signal: AbortSignal): Promise<Buffer> {
  for (let pause = 20;; pause = Math.min(pause * 2, 200)) {
    try { return await page.screenshot({ type:'png', scale:'css', animations:'allow', caret:'initial', timeout:operation().timeoutMs, signal }); }
    catch (error) { if (!noFrameYet(error) || signal.aborted) throw error; }
    await delay(pause, undefined, { signal });
  }
}

export const sameGeometry = (a: ViewportGeometry, b: ViewportGeometry) =>
  (Object.keys(a) as (keyof ViewportGeometry)[]).every(key => a[key] === b[key]);

export async function viewportGeometry(page: Page, op: OperationContext): Promise<ViewportGeometry> {
  // The first predicate evaluation returns only viewport numbers. A primitive handle avoids a
  // second unbounded page evaluation during jsonValue; the native wait honors cancellation.
  const value = await page.waitForFunction(() => {
    const viewport = window.visualViewport;
    return JSON.stringify({ width: viewport?.width ?? innerWidth, height: viewport?.height ?? innerHeight,
      scale: viewport?.scale ?? 1, offsetX: viewport?.offsetLeft ?? 0, offsetY: viewport?.offsetTop ?? 0,
      scrollX: window.scrollX, scrollY: window.scrollY });
  }, undefined, { timeout: op.timeoutMs, signal: op.signal });
  try {
    const geometry = JSON.parse(await value.jsonValue()) as ViewportGeometry;
    if (!geometry || !(['width','height','scale','offsetX','offsetY','scrollX','scrollY'] as const).every(key => Number.isFinite(geometry[key])) ||
      geometry.width <= 0 || geometry.height <= 0 || geometry.scale <= 0)
      throw new BrowserError('SCREEN_VIEWPORT_UNSUPPORTED', 'The browser viewport geometry could not be established.');
    return geometry;
  } finally { await value.dispose(); }
}

/** Starts counting scroll events on any element before a wheel is sent. */
export async function watchScroll(page: Page, op: OperationContext): Promise<void> {
  const handle = await page.waitForFunction(key => {
    const slot = window as unknown as Record<symbol, ScrollWatch | undefined>, id = Symbol.for(key);
    slot[id]?.stop();
    const watch: ScrollWatch = { events: 0, seen: 0, quiet: 0, start: 0, stop: () => removeEventListener('scroll', count, true) };
    const count = () => { watch.events++; };
    addEventListener('scroll', count, { capture: true, passive: true });
    slot[id] = watch;
    return true;
  }, scroll.key, { timeout: op.timeoutMs, signal: op.signal });
  await handle.dispose();
}

/** Waits, per animation frame, until the scroll that followed a wheel has settled. Its own cap only ends the wait. */
export async function scrollSettled(page: Page, op: OperationContext): Promise<void> {
  const signal = AbortSignal.any([op.signal, AbortSignal.timeout(Math.min(op.timeoutMs, scroll.capMs + 500))]);
  try {
    const handle = await page.waitForFunction(({ key, quietFrames, idleMs, capMs }) => {
      const slot = window as unknown as Record<symbol, ScrollWatch | undefined>, id = Symbol.for(key), watch = slot[id];
      if (!watch) return true;
      const now = performance.now();
      watch.start ||= now;
      if (watch.events !== watch.seen) { watch.seen = watch.events; watch.quiet = 0; } else watch.quiet++;
      if (!(watch.events ? watch.quiet >= quietFrames : now - watch.start >= idleMs) && now - watch.start < capMs) return false;
      watch.stop(); delete slot[id];
      return true;
    }, scroll, { polling: 'raf', timeout: 0, signal });
    await handle.dispose();
  } catch (error) { if (op.signal.aborted || page.isClosed()) throw error; }
}
