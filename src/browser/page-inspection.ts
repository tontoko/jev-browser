import { createHash } from 'node:crypto';
import type { ElementHandle, Page } from 'playwright-core';
import { BrowserError } from '../errors.js';
import type { NativeCommand } from '../native-schemas.js';
import { publicURL, type Captured } from '../observation.js';
import { runPerfAudit, type PerfAuditOptions, type PerfAuditResult } from '../perf-audit.js';
import type {
  DiagnoseResult,
  FindElementsQuery,
  FindElementsResult,
  OperationOptions,
  ReadPageResult,
  Snapshot,
  WebMcpToolInfo,
} from '../types.js';

export interface TakeScreenshotRequest {
  target?: string;
  ref?: string;
  element?: string;
  frame?: number;
  filename?: string;
  fullPage?: boolean;
  type?: 'png' | 'jpeg';
  quality?: number;
  annotate?: boolean;
  ifChanged?: boolean;
}

export function filterSnapshotElements(snap: Snapshot, query: FindElementsQuery): FindElementsResult {
  const role = query.role?.trim().toLowerCase();
  const text = query.text?.trim().toLowerCase();
  const tag = query.tag?.trim().toLowerCase();
  const fieldName = query.fieldName?.trim().toLowerCase();
  const inputType = query.inputType?.trim().toLowerCase();
  const limit = Math.min(Math.max(query.limit ?? 20, 1), 200);
  const matched = snap.elements.filter(el => {
    if (role && el.role.toLowerCase() !== role) return false;
    if (tag && el.tag.toLowerCase() !== tag) return false;
    if (inputType && el.inputType.toLowerCase() !== inputType) return false;
    if (query.disabled !== undefined && el.disabled !== query.disabled) return false;
    if (fieldName && !(el.fieldName ?? '').toLowerCase().includes(fieldName)) return false;
    if (text) {
      const hay = [el.name, el.context, el.fieldName ?? '', el.formName ?? ''].join(' ').toLowerCase();
      if (!hay.includes(text)) return false;
    }
    return true;
  });
  return { url: snap.url, title: snap.title, total: matched.length, elements: matched.slice(0, limit) };
}

export async function captureAnnotatedScreenshot(
  host: {
    page: () => Page;
    snapshot: (options: OperationOptions) => Promise<Snapshot>;
    snapshotCapture: () => Captured | undefined;
    native: (command: NativeCommand, options: OperationOptions) => Promise<Record<string, unknown>>;
    getLastHash: () => string | undefined;
    setLastHash: (hash: string) => void;
  },
  request: TakeScreenshotRequest,
  options: OperationOptions,
): Promise<Record<string, unknown>> {
  const { annotate, ifChanged, ...nativeArgs } = request;
  let annotations: Array<{ index: number; ref: string; role: string; name: string }> | undefined;
  if (annotate) {
    const snap = await host.snapshot(options);
    const refs = host.snapshotCapture()?.refs;
    const handles: ElementHandle<Element>[] = [];
    const meta: Array<{ ref: string; role: string; name: string }> = [];
    for (const el of snap.elements) {
      if (el.frame !== 0) continue;
      const entry = refs?.get(el.id);
      if (!entry) continue;
      handles.push(entry.handle);
      meta.push({ ref: el.id, role: el.role, name: el.name.slice(0, 80) });
    }
    annotations = await host.page().evaluate(
      ({ elements, items }) => {
        document.getElementById('__jev_som_overlay')?.remove();
        const root = document.createElement('div');
        root.id = '__jev_som_overlay';
        root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        const placed: Array<{ index: number; ref: string; role: string; name: string }> = [];
        for (let i = 0; i < elements.length && placed.length < 60; i++) {
          const el = elements[i];
          const item = items[i];
          if (!el || !item || !el.isConnected) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) continue;
          const index = placed.length + 1;
          const x = Math.max(0, Math.round(rect.left));
          const y = Math.max(0, Math.round(rect.top));
          const badge = document.createElement('div');
          badge.textContent = String(index);
          badge.style.cssText = `position:fixed;left:${x}px;top:${y}px;background:#111;color:#ffd43b;border:1px solid #ffd43b;font:700 11px/1.2 monospace;padding:1px 4px;border-radius:3px;box-shadow:0 1px 3px rgba(0,0,0,.45);`;
          root.appendChild(badge);
          placed.push({ index, ref: item.ref, role: item.role, name: item.name });
        }
        document.documentElement.appendChild(root);
        return placed;
      },
      { elements: handles, items: meta },
    );
  }
  try {
    const shot = await host.native({ command: 'take_screenshot', ...nativeArgs }, options);
    const data = String(shot.data ?? '');
    const hash = createHash('sha256').update(data, 'base64').digest('hex').slice(0, 24);
    if (ifChanged && host.getLastHash() === hash) {
      return { unchanged: true, hash, mimeType: shot.mimeType, ...(annotations ? { annotations } : {}) };
    }
    host.setLastHash(hash);
    return { ...shot, hash, ...(annotations ? { annotations } : {}) };
  } finally {
    if (annotate) {
      await host
        .page()
        .evaluate(() => {
          document.getElementById('__jev_som_overlay')?.remove();
        })
        .catch(() => undefined);
    }
  }
}

export async function extractPageContent(page: Page, maxChars: number): Promise<ReadPageResult> {
  const extracted = await page.evaluate(limit => {
    const root = document.querySelector('main, article, [role=main]') ?? document.body;
    const skip = new Set(['NAV', 'HEADER', 'FOOTER', 'ASIDE', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);
    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .map(h => (h.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 20);
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const t = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (t) parts.push(t);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      if (skip.has(el.tagName)) return;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return;
      if (/^H[1-6]$/.test(el.tagName)) {
        const level = Number(el.tagName[1]);
        const headingText = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (headingText) parts.push(`\n${'#'.repeat(level)} ${headingText}\n`);
        return;
      }
      for (const child of Array.from(el.childNodes)) walk(child);
      if (['P', 'DIV', 'LI', 'TR', 'SECTION', 'ARTICLE', 'BR'].includes(el.tagName)) parts.push('\n');
    };
    if (root) walk(root);
    const raw = parts
      .join(' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    const truncated = raw.length > limit;
    return {
      title: document.title,
      headings,
      text: truncated ? raw.slice(0, limit) : raw,
      length: raw.length,
      truncated,
    };
  }, maxChars);
  return { url: publicURL(page.url()), ...extracted };
}

export async function executeWebMcp(
  page: Page,
  request: { action: 'list' | 'call'; name?: string; args?: Record<string, unknown> },
): Promise<{ supported: boolean; untrusted: true; tools?: WebMcpToolInfo[]; result?: unknown }> {
  if (request.action === 'list') {
    const res = await page.evaluate(async () => {
      const mc = (navigator as unknown as { modelContext?: Record<string, unknown> }).modelContext;
      if (!mc) return { supported: false as const, tools: [] as Array<{ name: string; description?: string; inputSchema?: unknown }> };
      const raw =
        typeof mc.listTools === 'function'
          ? await (mc.listTools as () => Promise<unknown>)()
          : typeof mc.getTools === 'function'
            ? await (mc.getTools as () => Promise<unknown>)()
            : Array.isArray(mc.tools)
              ? mc.tools
              : [];
      const list = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && 'tools' in raw && Array.isArray((raw as { tools: unknown[] }).tools)
          ? (raw as { tools: unknown[] }).tools
          : [];
      const tools = list
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string'))
        .map(item => ({
          name: String(item.name),
          ...(typeof item.description === 'string' ? { description: item.description } : {}),
          ...(item.inputSchema !== undefined ? { inputSchema: item.inputSchema } : {}),
        }));
      return { supported: true as const, tools };
    });
    return { ...res, untrusted: true };
  }
  if (!request.name) throw new BrowserError('INVALID_ARGUMENT', 'webmcp call requires a tool name.');
  const res = await page.evaluate(
    async ({ name, args }) => {
      const mc = (navigator as unknown as { modelContext?: Record<string, unknown> }).modelContext;
      if (!mc) return { supported: false as const, result: null };
      const fn =
        typeof mc.callTool === 'function'
          ? (mc.callTool as (n: string, a: unknown) => Promise<unknown>)
          : typeof mc.executeTool === 'function'
            ? (mc.executeTool as (n: string, a: unknown) => Promise<unknown>)
            : null;
      if (!fn) throw new Error('navigator.modelContext does not expose callTool/executeTool.');
      const output = await fn.call(mc, name, args ?? {});
      return { supported: true as const, result: output ?? null };
    },
    { name: request.name, args: request.args ?? {} },
  );
  return { ...res, untrusted: true };
}

export async function runPerfAuditOp(
  host: {
    page: () => Page;
    native: (command: NativeCommand, options: OperationOptions) => Promise<Record<string, unknown>>;
    exclusive: <T>(options: OperationOptions, fn: () => Promise<T>, command?: string) => Promise<T>;
    getPreviousPerfAudit: () => PerfAuditResult | undefined;
    setPreviousPerfAudit: (result: PerfAuditResult) => void;
  },
  options: OperationOptions & PerfAuditOptions,
): Promise<PerfAuditResult> {
  const consoleRes = await host.native({ command: 'console_messages', level: 'error' }, options).catch(() => ({ messages: [] }));
  const consoleErrors = ((consoleRes.messages as Array<{ text?: string }> | undefined) ?? []).map(m => String(m.text ?? '')).filter(Boolean);
  const netRes = await host.native({ command: 'network_requests' }, options).catch(() => ({ requests: [] }));
  const failedRequests = ((netRes.requests as Array<{ url: string; method?: string; status?: number; failure?: string }> | undefined) ?? []).filter(
    r => (typeof r.status === 'number' && r.status >= 400) || Boolean(r.failure),
  );
  return host.exclusive(
    options,
    async () => {
      const result = await runPerfAudit(host.page(), options, host.getPreviousPerfAudit(), { consoleErrors, failedRequests });
      host.setPreviousPerfAudit(result);
      return result;
    },
    'perf_audit',
  );
}

async function collectDomDiagnostics(page: Page) {
  const frames = page.frames().length;
  const stats = await page.evaluate(() => {
    const dialogs = Array.from(document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]')).filter(el => {
      const style = window.getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    });
    const modals = dialogs
      .slice(0, 5)
      .map(el => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140))
      .filter(Boolean);
    const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
      .map(h => (h.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 10);
    const ae = document.activeElement;
    const activeElement =
      ae && ae !== document.body
        ? {
            tag: ae.tagName.toLowerCase(),
            id: ae.id || '',
            role: ae.getAttribute('role') || '',
            name: (ae.getAttribute('aria-label') || (ae as HTMLInputElement).name || '').slice(0, 80),
          }
        : null;
    return {
      readyState: document.readyState,
      forms: document.forms.length,
      inputs: document.querySelectorAll('input, textarea, select').length,
      buttons: document.querySelectorAll('button, [role=button], input[type=submit], input[type=button]').length,
      links: document.querySelectorAll('a[href]').length,
      iframes: document.querySelectorAll('iframe').length,
      dialogs: dialogs.length,
      modals,
      headings,
      activeElement,
    };
  });
  return { frames, ...stats };
}

export async function buildDiagnoseResult(
  host: {
    page: () => Page;
    snapshot: (options: OperationOptions) => Promise<Snapshot>;
    exclusive: <T>(options: OperationOptions, fn: () => Promise<T>, command?: string) => Promise<T>;
    native: (command: NativeCommand, options: OperationOptions) => Promise<Record<string, unknown>>;
  },
  options: OperationOptions,
): Promise<DiagnoseResult> {
  const started = performance.now();
  const snap = await host.snapshot(options);
  const domInfo = await host.exclusive(options, () => collectDomDiagnostics(host.page()), 'diagnose');
  const consoleRes = await host.native({ command: 'console_messages', level: 'warning' }, options);
  const messages = (consoleRes.messages as Array<{ type?: string }> | undefined) ?? [];
  const consoleErrors = messages.filter(m => m.type === 'error').slice(-20);
  const consoleWarnings = messages.filter(m => m.type === 'warning' || m.type === 'warn').length;
  const netRes = await host.native({ command: 'network_requests' }, options);
  const requests = (netRes.requests as Array<{ status?: number; failure?: string }> | undefined) ?? [];
  const failedRequests = requests.filter(r => (typeof r.status === 'number' && r.status >= 400) || Boolean(r.failure)).slice(-20);
  return {
    url: snap.url,
    title: snap.title,
    readyState: domInfo.readyState,
    counts: {
      elements: snap.elements.length,
      texts: snap.texts.length,
      frames: domInfo.frames,
      forms: domInfo.forms,
      inputs: domInfo.inputs,
      buttons: domInfo.buttons,
      links: domInfo.links,
      iframes: domInfo.iframes,
      dialogs: domInfo.dialogs,
    },
    modals: domInfo.modals,
    headings: domInfo.headings,
    activeElement: domInfo.activeElement,
    consoleErrors,
    consoleWarnings,
    failedRequests,
    truncated: snap.truncated,
    durationMs: Math.round(performance.now() - started),
  };
}
