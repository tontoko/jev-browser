import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ElementHandle, Locator, Route } from 'playwright-core';
import { BrowserError } from './errors.js';
import { publicURL } from './observation.js';
import { redactString } from './redact.js';
import { BrowserEvents } from './browser-events.js';
import type { ParsedNativeCommand } from './native-schemas.js';
import type { OperationContext } from './types.js';
const expired = Symbol('expired');
const MAX_ASSERTION_VALUE_LENGTH = 200;

type PollResult = { matched: true } | { matched: false; observed: boolean; actual?: unknown };

/** Sanitize and bound expected/actual values emitted on ASSERTION_FAILED details. */
export function sanitizeAssertionValue(
  property: string,
  value: unknown,
  options: { isPassword?: boolean } = {},
): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value ?? null;
  }
  if (property === 'value' && options.isPassword) return '[REDACTED]';
  let text = typeof value === 'string' ? value : String(value);
  if (property === 'url') text = publicURL(text);
  text = redactString(text);
  return text.length > MAX_ASSERTION_VALUE_LENGTH ? `${text.slice(0, MAX_ASSERTION_VALUE_LENGTH - 1)}…` : text;
}

/** expect.poll's intervals and deadline. Playwright Test itself is not loaded: it refuses to load beside a caller's own copy. */
async function poll(read: () => Promise<unknown>, expected: unknown, timeoutMs: number, signal: AbortSignal): Promise<PollResult> {
  const deadline = performance.now() + timeoutMs;
  let observed = false;
  let lastActual: unknown;
  for (let attempt = 0; ; attempt++) {
    const race = new AbortController();
    try {
      if (attempt) {
        const interval = [100, 250, 500][attempt - 1] ?? 1000;
        if (performance.now() + interval >= deadline) return { matched: false, observed, ...(observed ? { actual: lastActual } : {}) };
        await delay(interval, undefined, { signal });
      }
      // Like expect.poll, a read still pending at the deadline is abandoned.
      const actual = await Promise.race([read(), delay(Math.max(0, deadline - performance.now()), expired, { signal: AbortSignal.any([signal, race.signal]) })]);
      if (actual === expired) return { matched: false, observed, ...(observed ? { actual: lastActual } : {}) };
      observed = true;
      lastActual = actual;
      if (Object.is(actual, expected)) return { matched: true };
    } catch (error) {
      // A Playwright wait that timed out is an unmet expectation. Other read errors, such as strict-mode violations, keep their cause.
      signal.throwIfAborted(); if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
    } finally { race.abort(); }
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
        // Resolve all targets first in field index order. A missing/expired/ambiguous target must not partially fill the form.
        const fields: Array<{ field: (typeof c.fields)[number]; target: Locator | ElementHandle<Element> }> = [];
        for (const [fieldIndex, field] of c.fields.entries()) {
          op.signal.throwIfAborted();
          let target: Locator | ElementHandle<Element>;
          try {
            target = await this.target(field);
          } catch (error) {
            if (error instanceof BrowserError && error.code === 'STALE_TARGET') {
              error.details = { ...error.details, fieldIndex };
            }
            throw error;
          }
          if ('count' in target) {
            const matchCount = await target.count();
            if (matchCount === 0) {
              throw new BrowserError('NOT_FOUND', `Form field ${fieldIndex} matched no elements before filling.`, {
                details: { fieldIndex, matchCount: 0 },
              });
            }
            if (matchCount > 1) {
              throw new BrowserError(
                'AMBIGUOUS_TARGET',
                `Form field ${fieldIndex} matched ${matchCount} elements; every form field must resolve to exactly one element before filling.`,
                { details: { fieldIndex, matchCount } },
              );
            }
          }
          fields.push({ field, target });
        }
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
        if (c.time !== undefined) await delay(c.time * 1000, undefined, { signal: op.signal });
        if (c.text !== undefined) await page.getByText(c.text, { exact: false }).first().waitFor({ ...time, state: 'visible' });
        if (c.textGone !== undefined) await page.getByText(c.textGone, { exact: false }).first().waitFor({ ...time, state: 'hidden' });
        if (c.target !== undefined) await page.locator(c.target).waitFor({ ...time, state: c.state ?? 'visible' });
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
        if (!this.config.allowEvaluate) throw new BrowserError('CAPABILITY_DISABLED', 'Page evaluation requires allowEvaluate / --caps evaluate.', { details: { capability: 'evaluate' } });
        if (c.target || c.ref) throw new BrowserError('INVALID_ARGUMENT', 'Evaluation accepts a page function. Use a selector inside that function, or the SDK Page for element callbacks.');
        // This expression is evaluated by Playwright in the page, never as Node code.
        const value = await page.evaluate(`(${c.function})(${JSON.stringify(c.arg ?? null)})`);
        return { value: value ?? null };
      }
      case 'init_script': {
        if (!this.config.allowEvaluate) throw new BrowserError('CAPABILITY_DISABLED', 'Init scripts require allowEvaluate / --caps evaluate.', { details: { capability: 'evaluate' } });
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
        const expected = c.expected ?? true;
        const pollTimeoutMs = op.timeoutMs < 5000 ? Math.max(0, op.timeoutMs - 25) : 5000;
        const result = await poll(actual, expected, pollTimeoutMs, op.signal);
        if (!result.matched) {
          const isPassword = c.property === 'value' && t && result.observed
            ? await ('count' in t
                ? (t as Locator).evaluate(el => el instanceof HTMLInputElement && el.type.toLowerCase() === 'password', undefined, { timeout: 250 })
                : (t as ElementHandle<Element>).evaluate(el => el instanceof HTMLInputElement && el.type.toLowerCase() === 'password')
              ).catch(() => false)
            : false;
          throw new BrowserError('ASSERTION_FAILED', `Native ${c.property} assertion did not match the expected value.`, {
            details: {
              property: c.property,
              expected: sanitizeAssertionValue(c.property, expected, { isPassword }),
              actual: result.observed ? sanitizeAssertionValue(c.property, result.actual, { isPassword }) : null,
              ...(result.observed ? {} : { timedOut: true }),
            },
          });
        }
        return { status: 'complete', reason: 'verified' };
      }
    }
  }
}
