import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Frame, Locator, Page, Route } from 'playwright-core';
import { BrowserError } from './errors.js';
import { publicURL } from './observation.js';
import { BrowserEvents } from './browser-events.js';
import type { ParsedNativeCommand } from './native-schemas.js';
import type { OperationContext } from './types.js';
const expired = Symbol('expired');
/** expect.poll's intervals and deadline. Playwright Test itself is not loaded: it refuses to load beside a caller's own copy. */
async function poll(read: () => Promise<unknown>, expected: unknown, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    const race = new AbortController();
    try {
      if (attempt) { const interval = [100, 250, 500][attempt - 1] ?? 1000; if (performance.now() + interval >= deadline) return false; await delay(interval, undefined, { signal }); }
      // Like expect.poll, a read still pending at the deadline is abandoned.
      const actual = await Promise.race([read(), delay(Math.max(0, deadline - performance.now()), expired, { signal: AbortSignal.any([signal, race.signal]) })]);
      if (actual === expired) return false;
      if (Object.is(actual, expected)) return true;
    } catch (error) {
      // A Playwright wait that timed out is an unmet expectation. Other read errors, such as strict-mode violations, keep their cause.
      signal.throwIfAborted(); if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
    } finally { race.abort(); }
  }
}
const detachedFrameError = /Frame (?:was|has been) detached|Execution context was destroyed/;

function attachedFrames(page: Page): Frame[] {
  return page.frames().filter(frame => !frame.isDetached());
}

async function waitForCondition(
  check: () => Promise<boolean>,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new BrowserError('TIMEOUT', 'The wait condition was not met before the timeout.', {
        retryable: true,
        cause: new Error('wait_for timeout exceeded'),
      });
    }
    const race = new AbortController();
    let matched: boolean | typeof expired;
    try {
      matched = await Promise.race([
        check(),
        delay(remaining, expired, { signal: AbortSignal.any([signal, race.signal]) }),
      ]);
    } finally {
      race.abort();
    }
    if (matched === true) return;
    if (matched === expired) {
      throw new BrowserError('TIMEOUT', 'The wait condition was not met before the timeout.', {
        retryable: true,
        cause: new Error('wait_for timeout exceeded'),
      });
    }
    const left = deadline - performance.now();
    if (left <= 0) {
      throw new BrowserError('TIMEOUT', 'The wait condition was not met before the timeout.', {
        retryable: true,
        cause: new Error('wait_for timeout exceeded'),
      });
    }
    const interval = [50, 100, 150][attempt] ?? 250;
    await delay(Math.min(interval, left), undefined, { signal });
  }
}

async function frameHasVisibleText(frame: Frame, text: string): Promise<boolean> {
  if (frame.isDetached()) return false;
  try {
    return await frame.getByText(text, { exact: false }).first().isVisible();
  } catch (error) {
    if (frame.isDetached() || (error instanceof Error && detachedFrameError.test(error.message))) return false;
    throw error;
  }
}

async function frameMatchesTarget(frame: Frame, selector: string, state: 'attached' | 'detached' | 'visible' | 'hidden'): Promise<boolean> {
  if (frame.isDetached()) return false;
  try {
    const locator = frame.locator(selector);
    const count = await locator.count();
    if (state === 'attached' || state === 'detached') return count > 0;
    if (count === 0) return false;
    return await locator.first().isVisible();
  } catch (error) {
    if (frame.isDetached() || (error instanceof Error && detachedFrameError.test(error.message))) return false;
    throw error;
  }
}

const TEMPORAL_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);

/** Normalize common date/time formatting variations to HTML5 input value format. */
export function normalizeTemporalInput(inputType: string, raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  if (inputType === 'date') {
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
    if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
  } else if (inputType === 'time') {
    const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text);
    if (m) {
      const hh = m[1]!.padStart(2, '0');
      const mm = m[2]!.padStart(2, '0');
      const ss = m[3] !== undefined && Number(m[3]) !== 0 ? `:${m[3].padStart(2, '0')}` : '';
      return `${hh}:${mm}${ss}`;
    }
  } else if (inputType === 'datetime-local') {
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(text);
    if (m) {
      const ss = m[6] !== undefined && Number(m[6]) !== 0 ? `:${m[6].padStart(2, '0')}` : '';
      return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}T${m[4]!.padStart(2, '0')}:${m[5]!.padStart(2, '0')}${ss}`;
    }
  } else if (inputType === 'month') {
    const m = /^(\d{4})[-/.](\d{1,2})$/.exec(text);
    if (m) return `${m[1]}-${m[2]!.padStart(2, '0')}`;
  }
  return raw;
}

/** Reliably clear and overwrite text and pre-filled HTML5 date/time inputs, firing input/change events when needed. */
async function fillRobust(target: Locator | ElementHandle<Element>, rawText: string, time: { timeout: number; signal: AbortSignal }): Promise<void> {
  const readMeta = (el: Element) => {
    if (el instanceof HTMLInputElement) return { tag: 'input' as const, type: el.type.toLowerCase(), value: el.value };
    if (el instanceof HTMLTextAreaElement) return { tag: 'textarea' as const, type: '', value: el.value };
    return { tag: 'other' as const, type: '', value: '' };
  };
  const meta = await ('count' in target ? (target as Locator).evaluate(readMeta) : (target as ElementHandle<Element>).evaluate(readMeta))
    .catch(() => ({ tag: 'other' as const, type: '', value: '' }));

  const value = meta.tag === 'input' && TEMPORAL_INPUT_TYPES.has(meta.type) ? normalizeTemporalInput(meta.type, rawText) : rawText;

  // For pre-filled temporal inputs, explicitly clear before filling so browsers/controlled components accept the new value.
  if (meta.tag === 'input' && TEMPORAL_INPUT_TYPES.has(meta.type) && meta.value !== '' && meta.value !== value) {
    await target.fill('', time).catch(() => undefined);
  }
  await target.fill(value, time);

  if (meta.tag === 'input' || meta.tag === 'textarea') {
    const readVal = (el: Element) => (el as HTMLInputElement | HTMLTextAreaElement).value;
    const after = await ('count' in target ? (target as Locator).evaluate(readVal) : (target as ElementHandle<Element>).evaluate(readVal)).catch(() => value);
    if (after !== value) {
      // Fallback for stubborn pre-filled date/time or controlled inputs: native value setter + input/change events.
      const forceSet = (el: Element, next: string) => {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, next);
        else (el as HTMLInputElement).value = next;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      if ('count' in target) await (target as Locator).evaluate(forceSet, value);
      else await (target as ElementHandle<Element>).evaluate(forceSet, value);
    }
  }
}

export class NativeBrowser extends BrowserEvents {
  async executeResolved(c: ParsedNativeCommand, target: Locator | ElementHandle<Element>, op: OperationContext): Promise<Record<string, unknown>> {
    const time = { timeout: op.timeoutMs, signal: op.signal }; op.signal.throwIfAborted();
    return this.action(async () => {
      switch (c.command) {
        case 'click': await target.click({ ...time, button: c.button, clickCount: c.doubleClick ? 2 : 1, modifiers: c.modifiers }); break;
        case 'hover': await target.hover(time); break;
        case 'type': if (c.slowly) { await target.fill('',time); await target.type(c.text,{...time,delay:30}); } else await fillRobust(target,c.text,time); if(c.submit)await target.press('Enter',time); break;
        case 'press_key': await target.press(c.key,time); break;
        case 'check': await target.setChecked(c.checked,time); break;
        case 'select_option': await target.selectOption(c.indices ? c.indices.map(index=>({index})) : c.by==='label' ? c.values!.map(label=>({label})) : c.by==='value' ? c.values!.map(value=>({value})) : c.values!,time); break;
        default: throw new BrowserError('INVALID_ARGUMENT','This command is not an element primitive.');
      }
    });
  }
  async execute(c: ParsedNativeCommand, op: OperationContext): Promise<Record<string, unknown>> {
    const page = this.host.page(), time = { timeout: op.timeoutMs, signal: op.signal };
    op.signal.throwIfAborted();
    switch (c.command) {
      case 'navigate': { const url = await this.host.validateURL(c.url); await page.goto(url, { ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) }; }
      case 'navigate_back': await page.goBack({ ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) };
      case 'navigate_forward': await page.goForward({ ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) };
      case 'reload': await page.reload({ ...time, waitUntil: 'domcontentloaded' }); return { url: publicURL(page.url()) };
      case 'click': case 'hover': case 'type': case 'check': case 'select_option':
        return this.executeResolved(c,await this.target(c),op);
      case 'press_key': return c.target || c.ref ? this.executeResolved(c,await this.target(c),op) : this.action(()=>page.keyboard.press(c.key));
      case 'fill_form': {
        // Resolve all targets first. A missing/expired reference must not partially fill the form.
        const fields = await Promise.all(c.fields.map(async field => {
          const target = await this.target(field);
          if ('count' in target && await target.count() !== 1) throw new BrowserError('INVALID_ARGUMENT', 'Every form field must resolve to exactly one observed element before filling.');
          return { field, target };
        }));
        return this.action(async () => {
          for (const { field, target } of fields) {
            op.signal.throwIfAborted();
            if (field.type === 'checkbox' || field.type === 'radio') { if (typeof field.value !== 'boolean') throw new BrowserError('INVALID_ARGUMENT', 'Checkbox/radio values must be boolean.'); await target.setChecked(field.value, time); }
            else if (field.type === 'combobox') { if (typeof field.value === 'boolean') throw new BrowserError('INVALID_ARGUMENT', 'Combobox values must be strings.'); await target.selectOption(field.value, time); }
            else { if (typeof field.value !== 'string') throw new BrowserError('INVALID_ARGUMENT', 'Text values must be strings.'); await fillRobust(target, field.value, time); }
          }
        });
      }
      case 'drag': {
        const a = await this.host.resolve(c.startTarget ?? c.startRef!, c.frame), b = await this.host.resolve(c.endTarget ?? c.endRef!, c.frame);
        return this.action(async () => { await a.hover(time); await page.mouse.down(); try { await b.hover(time); } finally { await page.mouse.up(); } });
      }
      case 'wait_for': {
        const deadline = performance.now() + op.timeoutMs;
        const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
        if (c.time !== undefined) await delay(c.time * 1000, undefined, { signal: op.signal });
        if (c.frame !== undefined) {
          const frame = page.frames()[c.frame];
          if (!frame || frame.isDetached()) throw new BrowserError('INVALID_ARGUMENT', 'Frame index is not present.');
          if (c.text !== undefined) await frame.getByText(c.text, { exact: false }).first().waitFor({ timeout: remaining(), signal: op.signal, state: 'visible' });
          if (c.textGone !== undefined) await frame.getByText(c.textGone, { exact: false }).first().waitFor({ timeout: remaining(), signal: op.signal, state: 'hidden' });
          if (c.target !== undefined) await frame.locator(c.target).waitFor({ timeout: remaining(), signal: op.signal, state: c.state ?? 'visible' });
          return { status: 'complete', reason: 'verified' };
        }
        if (c.text !== undefined) {
          const text = c.text;
          await waitForCondition(async () => {
            for (const frame of attachedFrames(page)) {
              if (await frameHasVisibleText(frame, text)) return true;
            }
            return false;
          }, deadline, op.signal);
        }
        if (c.textGone !== undefined) {
          const textGone = c.textGone;
          await waitForCondition(async () => {
            for (const frame of attachedFrames(page)) {
              if (await frameHasVisibleText(frame, textGone)) return false;
            }
            return true;
          }, deadline, op.signal);
        }
        if (c.target !== undefined) {
          const selector = c.target;
          const state = c.state ?? 'visible';
          const wantPresent = state === 'visible' || state === 'attached';
          await waitForCondition(async () => {
            for (const frame of attachedFrames(page)) {
              const matched = await frameMatchesTarget(frame, selector, state);
              if (wantPresent && matched) return true;
              if (!wantPresent && matched) return false;
            }
            return !wantPresent;
          }, deadline, op.signal);
        }
        return { status: 'complete', reason: 'verified' };
      }
      case 'tabs': {
        const pages = this.context.pages();
        if (c.action === 'new') { const url = c.url ? await this.host.validateURL(c.url) : undefined; const created = await this.context.newPage(); await this.host.select(created); if (url) await created.goto(url, { ...time, waitUntil: 'domcontentloaded' }); }
        if (c.action === 'select') { const selected = pages[c.index!]; if (!selected) throw new BrowserError('INVALID_ARGUMENT', 'Tab index is not present.'); await this.host.select(selected); }
        if (c.action === 'close') { const selected = c.index === undefined ? page : pages[c.index]; if (!selected) throw new BrowserError('INVALID_ARGUMENT', 'Tab index is not present.'); if (selected === page) { const replacement = pages.find(p => p !== selected) ?? await this.context.newPage(); await this.host.select(replacement); } await selected.close(); }
        return { tabs: await Promise.all(this.context.pages().map(async (p, index) => ({ index, pageId: this.pageId(p), selected: p === this.host.page(), url: publicURL(p.url()), title: await p.title() }))) };
      }
      case 'frames': return { frames: await Promise.all(page.frames().map(async (f, index) => ({ index, name: f.name(), url: publicURL(f.url()), title: await f.title() }))) };
      case 'handle_dialog': return this.handleDialog(c.accept, c.promptText);
      case 'file_upload': {
        const paths = await Promise.all(c.paths.map(p => this.files.input(p)));
        if (c.target || c.ref) await (await this.target(c)).setInputFiles(paths, time);
        else await this.takeChooser().setFiles(paths, time);
        return { status: 'executed', count: paths.length };
      }
      case 'downloads': {
        const selected = this.scoped(this.downloads), describe = ({ id, pageId, navigation, download: d }: typeof selected[number]) => ({ id, pageId, navigation, filename: d.suggestedFilename(), url: publicURL(d.url()) });
        if (c.action === 'list') return { downloads: c.allTabs ? this.downloads.map(describe) : selected.map((d, index) => ({ index, ...describe(d) })) };
        // Ids stay stable while the bounded list drops old entries; an index addresses the selected tab's current list.
        const d = (c.id !== undefined ? this.downloads.find(entry => entry.id === c.id) : selected[c.index!])?.download; if (!d) throw new BrowserError('INVALID_ARGUMENT', 'Download id or index is not present.');
        if (c.action === 'cancel') { await d.cancel(); return { status: 'cancelled' }; }
        // Never trust a server-provided suggested filename as a path.
        const path = await this.files.outputPath(c.filename ?? `${randomUUID()}.download`); await d.saveAs(path); return { path };
      }
      case 'take_screenshot': {
        const target = c.target || c.ref ? await this.target(c) : page;
        const data = await target.screenshot({ ...time, type: c.type, ...(c.type === 'jpeg' && c.quality !== undefined ? { quality: c.quality } : {}), ...(target === page ? { fullPage: c.fullPage } : {}) });
        const path = c.filename ? await this.files.write(data, c.filename, c.type) : undefined;
        return { mimeType: c.type === 'jpeg' ? 'image/jpeg' : 'image/png', data: data.toString('base64'), ...(path ? { path } : {}) };
      }
      case 'pdf': { const data = await page.pdf({ format: c.format, printBackground: c.printBackground }); return { path: await this.files.write(data, c.filename, 'pdf') }; }
      case 'resize': await page.setViewportSize({ width: c.width, height: c.height }); return { width: c.width, height: c.height };
      case 'console_messages': { const levels = c.level === 'error' ? ['error'] : c.level === 'warning' ? ['error', 'warning', 'warn'] : undefined; return { messages: this.scoped(this.messages, c.allTabs, c.clear).filter(m => !levels || levels.includes(m.type)) }; }
      case 'network_requests': return { requests: this.scoped(this.requests, c.allTabs, c.clear) };
      case 'evaluate': {
        if (!this.config.allowEvaluate) throw new BrowserError('CAPABILITY_DISABLED', 'Page evaluation requires allowEvaluate / --caps evaluate.');
        if (c.target || c.ref) throw new BrowserError('INVALID_ARGUMENT', 'Evaluation accepts a page function. Use a selector inside that function, or the SDK Page for element callbacks.');
        // This expression is evaluated by Playwright in the page, never as Node code.
        const value = await page.evaluate(`(${c.function})(${JSON.stringify(c.arg ?? null)})`);
        return { value: value ?? null };
      }
      case 'init_script': {
        if (!this.config.allowEvaluate) throw new BrowserError('CAPABILITY_DISABLED', 'Init scripts require allowEvaluate / --caps evaluate.');
        await this.context.addInitScript({ content: c.script }); return { status: 'installed' };
      }
      case 'storage': {
        const value = await page.evaluate(({ area, action, name, value }) => {
          const storage = area === 'local' ? localStorage : sessionStorage;
          if (action === 'get') return storage.getItem(name!);
          if (action === 'set') storage.setItem(name!, value!);
          if (action === 'delete') storage.removeItem(name!);
          if (action === 'clear') storage.clear();
          if (action === 'list') return Object.fromEntries(Array.from({ length: storage.length }, (_, i) => { const key = storage.key(i)!; return [key, storage.getItem(key)]; }));
          return null;
        }, c);
        return { value };
      }
      case 'cookies': {
        if (c.action === 'add') await this.context.addCookies(c.cookies!);
        if (c.action === 'clear') await this.context.clearCookies();
        return c.action === 'list' ? { cookies: await this.context.cookies(c.urls) } : { status: 'executed' };
      }
      case 'storage_state': return { path: await this.files.write(JSON.stringify(await this.context.storageState()), c.filename, 'json') };
      case 'trace': {
        if (c.action === 'start') { await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false }); this.traceStarted = true; return { status: 'recording' }; }
        if (!this.traceStarted) throw new BrowserError('NO_TRACE', 'This session did not start a trace.');
        const path = await this.files.outputPath(c.filename ?? `${randomUUID()}.zip`); await this.context.tracing.stop({ path }); this.traceStarted = false; return { path };
      }
      case 'route': {
        const previous = this.routes.get(c.pattern); if (previous) { await this.context.unroute(c.pattern, previous); this.routes.delete(c.pattern); }
        if (c.action !== 'remove') { const handler = async (r: Route) => { if (c.action === 'abort') await r.abort(); else await r.fulfill({ status: c.status ?? 200, contentType: c.contentType, body: c.body ?? '' }); }; await this.context.route(c.pattern, handler); this.routes.set(c.pattern, handler); }
        return { status: c.action === 'remove' ? 'removed' : 'installed' };
      }
      case 'mouse': {
        if (c.action === 'move') await page.mouse.move(c.x!, c.y!);
        if (c.action === 'click') return this.action(() => page.mouse.click(c.x!, c.y!, { button: c.button }));
        if (c.action === 'down') await page.mouse.down({ button: c.button });
        if (c.action === 'up') await page.mouse.up({ button: c.button });
        if (c.action === 'wheel') await page.mouse.wheel(c.deltaX ?? 0, c.deltaY ?? 0);
        return { status: 'executed' };
      }
      case 'assert': {
        const t = c.target || c.ref ? await this.target(c) : undefined;
        const actual = async () => {
          op.signal.throwIfAborted();
          switch (c.property) {
            case 'url': return page.url(); case 'title': return page.title();
            case 'visible': return t!.isVisible(); case 'hidden': return !(await t!.isVisible());
            case 'enabled': return t!.isEnabled(); case 'checked': return t!.isChecked();
            case 'text': return t!.textContent(); case 'value': return t!.inputValue();
            case 'count': return 'count' in t! ? (t as Locator).count() : (await (t as ElementHandle<Element>).evaluate(e => e.isConnected)) ? 1 : 0;
          }
        };
        if (!await poll(actual, c.expected ?? true, Math.min(op.timeoutMs, 5000), op.signal)) throw new BrowserError('ASSERTION_FAILED', `Native ${c.property} assertion did not match the expected value.`);
        return { status: 'complete', reason: 'verified' };
      }
    }
  }
}
