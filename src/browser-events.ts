import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext, ConsoleMessage, Dialog, Download, ElementHandle, FileChooser, Frame, Locator, Page, Request, Route } from 'playwright-core';
import type { Response as PwResponse } from 'playwright-core';
import { BrowserError } from './errors.js';
import { getNodeRuntime, unavailableFileAccess, type FileAccessLike } from './browser/runtime-adapters.js';
import { publicURL } from './observation.js';
import type { BrowserDialog, OpenedTabInfo, TabSummary } from './types.js';

export interface NativeBrowserConfig {
  fileRoots?: string[];
  outputDir?: string;
  captureDialogs?: boolean;
  allowEvaluate?: boolean;
}

type Target = Locator | ElementHandle<Element>;
export interface NativeHost {
  page(): Page;
  select(page: Page): Promise<void>;
  resolve(target: string, frame?: number): Promise<Target>;
  validateURL(url: string): Promise<string>;
}
type ActionOutcome =
  | { status: 'executed'; openedTabs?: OpenedTabInfo[] }
  | { status: 'dialog'; dialog: BrowserDialog; openedTabs?: OpenedTabInfo[] };
interface TrackedPage { id: number; navigation: number; chooser?: FileChooser; holdDialogs(hold: boolean): void; detach(): void }
const push = <T>(entries: T[], entry: T, limit: number) => { entries.push(entry); if (entries.length > limit) entries.shift(); };
/** Mechanical browser operations. The shared core supplies locking, authorization and reference identity. */
export class BrowserEvents {
  protected readonly files: FileAccessLike;
  protected readonly context: BrowserContext;
  private readonly tracked = new Map<Page, TrackedPage>();
  private pageCount = 0;
  private downloadCount = 0;
  protected readonly messages: { type: string; text: string; url: string; pageId: number }[] = [];
  protected readonly requests: { method: string; url: string; resourceType: string; pageId: number; status?: number; failure?: string }[] = [];
  protected readonly downloads: { id: number; pageId: number; navigation: number; download: Download }[] = [];
  protected readonly routes = new Map<string, (route: Route) => Promise<void>>();
  protected dialog?: Dialog;
  private dialogId = 0;
  private dialogPage?: Page;
  private dialogPageId?: number;
  protected dialogNotice?: () => void;
  protected pendingAction?: Promise<void>;
  protected traceStarted = false;
  private operating = false;
  protected readonly onPage = (page: Page) => this.attach(page);

  protected readonly config: NativeBrowserConfig;

  constructor(protected readonly host: NativeHost, config: NativeBrowserConfig) {
    this.config = {
      ...(config.fileRoots !== undefined ? { fileRoots: [...config.fileRoots] } : {}),
      ...(config.outputDir !== undefined ? { outputDir: config.outputDir } : {}),
      ...(config.captureDialogs !== undefined ? { captureDialogs: config.captureDialogs } : {}),
      ...(config.allowEvaluate !== undefined ? { allowEvaluate: config.allowEvaluate } : {}),
    };
    this.context = host.page().context();
    this.files = getNodeRuntime()?.createFileAccess(this.config.fileRoots, this.config.outputDir) ?? unavailableFileAccess();
    for (const page of this.context.pages()) this.attach(page);
    this.context.on('page', this.onPage);
  }
  private attach(page: Page): void {
    if (this.tracked.has(page)) return;
    let holding = false;
    const tracked: TrackedPage = {
      id: ++this.pageCount,
      navigation: 0,
      // A dialog listener disables Playwright's default dismissal and a file chooser listener suppresses the native picker,
      // so both exist only while Jev owns them. A chooser captured meanwhile stays available until its document navigates.
      holdDialogs: hold => {
        if (hold === holding) return; holding = hold;
        if (hold) { page.on('dialog', onDialog); page.on('filechooser', onChooser); } else { page.off('dialog', onDialog); page.off('filechooser', onChooser); }
      },
      detach: () => { tracked.holdDialogs(false); page.off('console', onConsole); page.off('pageerror', onError); page.off('request', onRequest); page.off('response', onResponse); page.off('requestfailed', onRequestFailed); page.off('download', onDownload); page.off('framenavigated', onNavigation); page.off('close', onClose); },
    };
    const onConsole = (m: ConsoleMessage) => push(this.messages, { type: m.type(), text: m.text(), url: publicURL(page.url()), pageId: tracked.id }, 500);
    const onError = (e: Error) => push(this.messages, { type: 'error', text: e.message, url: publicURL(page.url()), pageId: tracked.id }, 500);
    const reqEntries = new WeakMap<Request, { method: string; url: string; resourceType: string; pageId: number; status?: number; failure?: string }>();
    const onRequest = (r: Request) => {
      const entry = { method: r.method(), url: publicURL(r.url()), resourceType: r.resourceType(), pageId: tracked.id };
      reqEntries.set(r, entry);
      push(this.requests, entry, 1000);
    };
    const onResponse = (res: PwResponse) => {
      const entry = reqEntries.get(res.request());
      if (entry) entry.status = res.status();
    };
    const onRequestFailed = (r: Request) => {
      const entry = reqEntries.get(r);
      if (entry) entry.failure = r.failure()?.errorText ?? 'failed';
    };
    const onDownload = (d: Download) => push(this.downloads, { id: ++this.downloadCount, pageId: tracked.id, navigation: tracked.navigation, download: d }, 100);
    const onDialog = (d: Dialog) => { this.dialog = d; this.dialogId++; this.dialogPage = page; this.dialogPageId = tracked.id; this.dialogNotice?.(); };
    const onChooser = (c: FileChooser) => { tracked.chooser = c; };
    // A chooser belongs to the document that opened it; downloads record which main-frame navigation they came from.
    const onNavigation = (frame: Frame) => { if (frame === page.mainFrame()) { tracked.navigation++; tracked.chooser = undefined; } };
    const onClose = () => {
      tracked.detach();
      this.tracked.delete(page);
      if (this.dialogPage === page) this.clearDialogState();
    };
    page.on('console', onConsole); page.on('pageerror', onError); page.on('request', onRequest); page.on('response', onResponse); page.on('requestfailed', onRequestFailed); page.on('download', onDownload); page.on('framenavigated', onNavigation); page.on('close', onClose);
    tracked.holdDialogs(this.holdsDialogs());
    this.tracked.set(page, tracked);
  }
  private holdsDialogs(): boolean { return this.config.captureDialogs === true || this.operating; }
  /** Borrowed Pages keep Playwright's default dialog and file chooser handling outside Jev operations unless captureDialogs is set. */
  operate(active: boolean): void {
    this.operating = active;
    for (const tracked of this.tracked.values()) tracked.holdDialogs(this.holdsDialogs());
  }
  protected pageId(page: Page = this.host.page()): number | undefined { return this.tracked.get(page)?.id; }
  /** Telemetry for the selected tab, or for every tab; clearing removes only what was selected. */
  protected scoped<T extends { pageId: number }>(entries: T[], allTabs?: boolean, clear?: boolean): T[] {
    const pageId = this.pageId(), selected = entries.filter(entry => allTabs || entry.pageId === pageId);
    if (clear) entries.splice(0, entries.length, ...entries.filter(entry => !allTabs && entry.pageId !== pageId));
    return selected;
  }
  protected takeChooser(): FileChooser {
    const tracked = this.tracked.get(this.host.page()), chooser = tracked?.chooser;
    if (!tracked || !chooser) throw new BrowserError('NO_FILE_CHOOSER', 'Provide a file input target or open a file chooser on the selected tab first.');
    tracked.chooser = undefined; return chooser;
  }
  private clearDialogState(): void {
    this.dialog = undefined;
    this.dialogPage = undefined;
    this.dialogPageId = undefined;
    this.pendingAction = undefined;
  }
  async listTabs(): Promise<TabSummary[]> {
    const pages = this.context.pages().filter(p => !p.isClosed());
    return Promise.all(
      pages.map(async (p, index) => {
        this.attach(p);
        return {
          index,
          pageId: this.pageId(p)!,
          selected: p === this.host.page(),
          url: publicURL(p.url()),
          title: await p.title().catch(() => ''),
        };
      }),
    );
  }
  hasTab(index: number, pageId?: number): boolean {
    const target = this.context.pages()[index];
    if (!target || target.isClosed()) return false;
    this.attach(target);
    return pageId === undefined || this.pageId(target) === pageId;
  }
  private async collectOpenedTabs(candidates: Iterable<Page>): Promise<OpenedTabInfo[]> {
    const unique = [...new Set(candidates)];
    const opened: OpenedTabInfo[] = [];
    for (const p of unique) {
      if (p.isClosed()) continue;
      this.attach(p);
      await p.waitForLoadState('domcontentloaded', { timeout: 500 }).catch(() => undefined);
      if (p.isClosed()) continue;
      const index = this.context.pages().indexOf(p);
      if (index === -1) continue;
      const title = await p.title().catch(() => '');
      opened.push({ index, pageId: this.pageId(p)!, url: publicURL(p.url()), title });
    }
    return opened;
  }
  guard(command?: string): void {
    if (this.dialogPage?.isClosed()) this.clearDialogState();
    if ((this.dialog || this.pendingAction) && command !== 'handle_dialog') throw new BrowserError('DIALOG_PENDING', 'Answer the pending browser dialog with handle_dialog before another operation.');
  }
  isCurrentDialog(dialog: BrowserDialog): boolean {
    if (this.dialogPage?.isClosed()) this.clearDialogState();
    return !!this.dialog && dialog.id === this.dialogId && this.dialogPage === this.host.page();
  }
  private dialogResult(openedTabs?: OpenedTabInfo[]): ActionOutcome {
    const d = this.dialog!;
    return {
      status: 'dialog',
      dialog: { id: this.dialogId, type: d.type(), message: d.message(), defaultValue: d.defaultValue(), pageId: this.dialogPageId! },
      ...(openedTabs?.length ? { openedTabs } : {}),
    };
  }
  async action(fn: () => Promise<unknown>, options?: { detectPopups?: boolean; signal?: AbortSignal }): Promise<ActionOutcome> {
    this.guard();
    const beforePages = new Set(this.context.pages());
    const createdPages: Page[] = [];
    let resolveFirstPage: (() => void) | undefined;
    const firstNewPage = new Promise<void>(resolve => {
      resolveFirstPage = resolve;
    });
    const onNewPage = (page: Page) => {
      if (!beforePages.has(page)) {
        createdPages.push(page);
        resolveFirstPage?.();
      }
    };
    this.context.on('page', onNewPage);
    const notice = new Promise<'dialog'>(resolve => { this.dialogNotice = () => resolve('dialog'); });
    const task = Promise.resolve().then(fn).then(() => undefined);
    // Register a rejection observer even when the dialog wins the race.
    void task.catch(() => undefined);
    try {
      const result = await Promise.race([task.then(() => 'finished' as const), notice]);
      if (
        result === 'finished' &&
        options?.detectPopups &&
        createdPages.length === 0 &&
        !this.context.pages().some(p => !beforePages.has(p))
      ) {
        const wait = options.signal ? delay(250, undefined, { signal: options.signal }).catch(() => undefined) : delay(250);
        await Promise.race([firstNewPage, wait]);
      }
      const newlyOpened = [...createdPages, ...this.context.pages().filter(p => !beforePages.has(p))];
      const openedTabs = newlyOpened.length ? await this.collectOpenedTabs(newlyOpened) : [];
      if (result === 'dialog') {
        if (this.dialogPage?.isClosed() || !this.dialog) {
          this.clearDialogState();
          return { status: 'executed', ...(openedTabs.length ? { openedTabs } : {}) };
        }
        this.pendingAction = task;
        return this.dialogResult(openedTabs);
      }
      return { status: 'executed', ...(openedTabs.length ? { openedTabs } : {}) };
    } finally {
      this.context.off('page', onNewPage);
      this.dialogNotice = undefined;
    }
  }
  protected async handleDialog(accept: boolean, promptText?: string): Promise<ActionOutcome> {
    if (this.dialogPage?.isClosed()) this.clearDialogState();
    if (!this.dialog) throw new BrowserError('NO_DIALOG', 'There is no pending browser dialog.');
    const dialog = this.dialog; this.dialog = undefined;
    const notice = new Promise<'dialog'>(resolve => { this.dialogNotice = () => resolve('dialog'); });
    await (accept ? dialog.accept(promptText) : dialog.dismiss());
    const pending = this.pendingAction;
    try {
      const result = await Promise.race([(pending ?? Promise.resolve()).then(() => 'finished' as const), notice]);
      if (result === 'dialog' && this.dialog && !this.dialogPage?.isClosed()) return this.dialogResult();
      this.clearDialogState();
      return { status: 'executed' };
    } finally {
      this.dialogNotice = undefined;
      if (!this.dialog || this.dialogPage?.isClosed()) this.clearDialogState();
    }
  }
  /** Dismisses held dialogs, including ones the resumed action opens next, for surfaces that cannot answer them. Returns whether any were held. */
  async dismissDialogs(limit = 20): Promise<boolean> {
    let dismissed = false;
    for (let i = 0; i < limit && (this.dialog || this.pendingAction); i++) {
      dismissed = true;
      if (!this.dialog || this.dialogPage?.isClosed()) { this.clearDialogState(); break; }
      // A dialog of a closed page can no longer be answered; it must not keep blocking the session.
      try { await this.handleDialog(false); } catch { this.clearDialogState(); }
    }
    return dismissed;
  }
  protected async target(args: { target?: string; ref?: string; frame?: number }): Promise<Target> {
    const target = args.target ?? args.ref;
    if (!target) throw new BrowserError('INVALID_ARGUMENT', 'An element reference or selector is required.');
    return this.host.resolve(target, args.frame);
  }
  async dispose(): Promise<void> {
    this.context.off('page', this.onPage);
    if (this.dialog) { await this.dialog.dismiss().catch(() => undefined); }
    await this.pendingAction?.catch(() => undefined);
    this.clearDialogState();
    for (const tracked of this.tracked.values()) tracked.detach(); this.tracked.clear();
    for (const [pattern, handler] of this.routes) await this.context.unroute(pattern, handler).catch(() => undefined);
    this.routes.clear();
    if (this.traceStarted) await this.context.tracing.stop().catch(() => undefined);
    this.traceStarted = false;
  }
}
