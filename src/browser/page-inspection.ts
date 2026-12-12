import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { FrameActiveElement, FrameContentResult, FrameDiagnosticsResult } from '../dom-inspect.js';
import { BrowserError } from '../errors.js';
import type { NativeCommand } from '../native-schemas.js';
import { publicURL, runJevDomInFrame, type Captured } from '../observation.js';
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
    const fullPage = Boolean(nativeArgs.fullPage);
    const viewport = await host.page().evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
    }));
    const boxes: Array<{ index: number; ref: string; role: string; name: string; x: number; y: number }> = [];
    let idx = 1;
    for (const el of snap.elements) {
      if (boxes.length >= 60) break;
      const entry = host.snapshotCapture()?.refs.get(el.id);
      if (!entry) continue;
      const box = await entry.handle.boundingBox().catch(() => null);
      if (!box || box.width < 2 || box.height < 2) continue;
      if (!fullPage) {
        if (box.x + box.width <= 0 || box.y + box.height <= 0 || box.x >= viewport.width || box.y >= viewport.height) continue;
      } else if (box.x + viewport.scrollX + box.width <= 0 || box.y + viewport.scrollY + box.height <= 0) {
        continue;
      }
      const x = Math.max(0, Math.round(fullPage ? box.x + viewport.scrollX : box.x));
      const y = Math.max(0, Math.round(fullPage ? box.y + viewport.scrollY : box.y));
      boxes.push({
        index: idx++,
        ref: el.id,
        role: el.role,
        name: el.name.slice(0, 80),
        x,
        y,
      });
    }
    annotations = boxes.map(({ index, ref, role, name }) => ({ index, ref, role, name }));
    await host.page().evaluate(
      ({ items, full }) => {
        document.getElementById('__jev_som_overlay')?.remove();
        const root = document.createElement('div');
        root.id = '__jev_som_overlay';
        const pos = full ? 'absolute' : 'fixed';
        root.style.cssText = full
          ? 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;'
          : 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        for (const item of items) {
          const badge = document.createElement('div');
          badge.textContent = String(item.index);
          badge.style.cssText = `position:${pos};left:${item.x}px;top:${item.y}px;background:#111;color:#ffd43b;border:1px solid #ffd43b;font:700 11px/1.2 monospace;padding:1px 4px;border-radius:3px;box-shadow:0 1px 3px rgba(0,0,0,.45);`;
          root.appendChild(badge);
        }
        document.documentElement.appendChild(root);
      },
      { items: boxes, full: fullPage },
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
  const headings: string[] = [];
  const textSegments: string[] = [];
  let title = '';
  const mainFrame = page.mainFrame();
  for (const frame of page.frames()) {
    const content = await runJevDomInFrame<FrameContentResult>(page, frame, 'JevDOM.readFrameContent()');
    if (!content) continue;
    if (frame === mainFrame) title = content.title;
    for (const heading of content.headings) {
      if (headings.length < 20) headings.push(heading);
    }
    if (content.text) textSegments.push(content.text);
  }
  const raw = textSegments.join('\n\n').trim();
  const truncated = raw.length > maxChars;
  return {
    url: publicURL(page.url()),
    title,
    headings,
    text: truncated ? raw.slice(0, maxChars) : raw,
    length: raw.length,
    truncated,
  };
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
  const pageFrames = page.frames();
  const mainFrame = page.mainFrame();
  let readyState = 'complete';
  let forms = 0;
  let inputs = 0;
  let buttons = 0;
  let links = 0;
  let iframes = 0;
  let dialogs = 0;
  const modals: string[] = [];
  const headings: string[] = [];
  let mainActive: FrameActiveElement | null = null;
  let focusedChildActive: FrameActiveElement | null = null;
  let fallbackChildActive: FrameActiveElement | null = null;

  for (const frame of pageFrames) {
    const stats = await runJevDomInFrame<FrameDiagnosticsResult>(page, frame, 'JevDOM.diagnoseFrame()');
    if (!stats) continue;
    if (frame === mainFrame) {
      readyState = stats.readyState;
      mainActive = stats.activeElement;
    } else if (stats.activeElement && stats.activeElement.tag !== 'iframe') {
      if (stats.hasFocus) focusedChildActive = stats.activeElement;
      fallbackChildActive = stats.activeElement;
    }
    forms += stats.forms;
    inputs += stats.inputs;
    buttons += stats.buttons;
    links += stats.links;
    iframes += stats.iframes;
    dialogs += stats.dialogs;
    for (const modal of stats.modals) {
      if (modals.length < 5) modals.push(modal);
    }
    for (const heading of stats.headings) {
      if (headings.length < 10) headings.push(heading);
    }
  }

  const activeElement =
    mainActive?.tag === 'iframe' ? (focusedChildActive ?? fallbackChildActive ?? mainActive) : mainActive;

  return {
    frames: pageFrames.length,
    readyState,
    forms,
    inputs,
    buttons,
    links,
    iframes,
    dialogs,
    modals,
    headings,
    activeElement,
  };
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
