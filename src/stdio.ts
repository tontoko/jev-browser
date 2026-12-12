import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { JevBrowser } from './browser.js';
import { installNodeRuntime } from './browser/node-runtime.js';
installNodeRuntime();
import { createMcpServer, type ToolProfile } from './mcp.js';
import { BrowserError, publicError } from './errors.js';
import { redactSecrets } from './redact.js';
import type { BrowserLaunchOptions } from './types.js';
import type { Capability } from './capabilities.js';

/** Write a single redacted JSON error line to stderr for MCP stdio startup, transport, and shutdown failures. */
export function reportStdioError(error: unknown): void {
  process.stderr.write(`${JSON.stringify(redactSecrets(publicError(error)))}\n`);
}

/** Reject stray positional arguments in MCP mode and guide callers to pass --url. */
export function assertNoMcpPositionals(positionals: readonly string[]): void {
  if (!positionals.length) return;
  const hint = positionals.length === 1
    ? ` Pass --url ${positionals[0]} to open an initial page.`
    : ' Pass --url URL to open an initial page.';
  throw new BrowserError(
    'INVALID_ARGUMENT',
    `Unexpected positional argument(s) in MCP mode: ${positionals.join(' ')}.${hint}`,
  );
}

/** The official SDK owns transport and protocol; browser launch is lazy. */
export function startMcpStdio(options: BrowserLaunchOptions = {}, initialURL?: string, capabilities?: readonly Capability[], toolProfile?: ToolProfile): void {
  let browser: Promise<JevBrowser> | undefined;
  let ownedBrowser: JevBrowser | undefined;
  let closing = false;
  const lost = new WeakSet<JevBrowser>();
  const getBrowser = async () => {
    if (closing) throw new BrowserError('CLOSED', 'This browser session is closed.');
    if (browser) {
      const current = browser, core = await current, ended = core.isClosed || lost.has(core);
      if (closing || ended && options.screenOnly)
        throw new BrowserError('CLOSED', 'This browser session is closed.');
      if (!ended) return core;
      if (browser === current) browser = undefined;
      // The browser is already gone; releasing the core cannot fail the replacement launch.
      await core.close().catch(() => undefined);
    }
    const launching = browser ??= JevBrowser.launch(options).then(async core => {
      ownedBrowser = core;
      if (closing) { await core.close(); throw new BrowserError('CLOSED', 'This browser session is closed.'); }
      // A crashed, killed or disconnected browser closes its context.
      core.page.context().once('close', () => { lost.add(core); });
      try { if (initialURL) await core.goto(initialURL); return core; }
      catch (error) { await core.close(); throw error; }
    });
    // An ordinary failed launch is not cached, so a later call can launch again; screen-only startup stays final.
    if (!options.screenOnly) launching.catch(() => { if (browser === launching) browser = undefined; });
    return launching;
  };
  const closeBrowser = async () => {
    closing = true;
    await ownedBrowser?.close();
    // Startup may still be launching; its continuation observes closing before navigation.
    await browser?.catch(() => undefined);
  };
  const report = (error: unknown) => { reportStdioError(error); };
  const handle = serveStdio(() => {
    const server = createMcpServer(getBrowser, { screenOnly: options.screenOnly, capabilities, vision: options.vision !== undefined, toolProfile });
    server.server.onclose = () => { void closeBrowser().catch(report); };
    return server;
  }, { onerror: report });
  process.stdin.once('end', () => { void closeBrowser().catch(report); });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    void handle.close().then(closeBrowser).catch(report);
  });
}
