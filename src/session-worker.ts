import { createServer, type Server, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { JevBrowser } from './browser.js';
import { installNodeRuntime } from './browser/node-runtime.js';
installNodeRuntime();
import { publicURL } from './observation.js';
import { executeCommand, parseCommand } from './commands.js';
import { BrowserError, publicError } from './errors.js';
import type { BrowserLaunchOptions } from './types.js';
import { requireCapability, type Capability } from './capabilities.js';

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 8, retryDelay: 125 } as const;

function waitForResponse(res: ServerResponse): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      res.off('finish', done);
      res.off('close', done);
      resolve();
    };
    res.once('finish', done);
    res.once('close', done);
  });
}

interface Start { name: string; directory: string; options: BrowserLaunchOptions; optionsHash: string; url?: string; idleTimeoutMs: number; capabilities: Capability[] }
process.once('message', async (input: Start) => {
  let core: JevBrowser | undefined, server: Server | undefined, idle: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  let shutdownRequested = false;
  const token = randomBytes(32).toString('hex');
  const close = (onCoreClosed?: (error?: unknown) => Promise<void>) => closing ??= (async () => {
    clearTimeout(idle);
    process.off('message', onMessage);
    let closeError: unknown;
    try {
      await core?.close();
    } catch (error) {
      closeError = error;
    }
    if (onCoreClosed) await onCoreClosed(closeError);
    if (server) { server.close(); server.closeIdleConnections(); }
    await rm(input.directory, RM_OPTIONS);
    if (process.connected) process.disconnect();
    if (closeError && !onCoreClosed) throw closeError;
  })();
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => { void close(); }, input.idleTimeoutMs);
  };
  const requestShutdown = () => {
    shutdownRequested = true;
    if (core) void close();
  };
  const onMessage = (message: unknown) => {
    if (typeof message === 'object' && message !== null && (message as { type?: unknown }).type === 'shutdown') requestShutdown();
  };
  process.on('message', onMessage);
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, requestShutdown);
  try {
    core = await JevBrowser.launch(input.options);
    if (shutdownRequested) { await close(); return; }
    if (input.url) await core.goto(input.url);
    if (shutdownRequested) { await close(); return; }
    server = createServer(async (req, res) => {
      const respond = (status: number, value: object, closeConnection = false) => {
        res.writeHead(status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          ...(closeConnection ? { connection: 'close' } : {}),
        });
        res.end(JSON.stringify(value));
      };
      if (req.headers.origin) { respond(403, { ok: false, error: { code: 'ORIGIN_DENIED', message: 'Browser-origin requests are not accepted.' } }); return; }
      const supplied = Buffer.from(req.headers.authorization ?? ''), expected = Buffer.from(`Bearer ${token}`);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { respond(401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'A private session token is required.' } }); return; }
      if (req.method !== 'POST' || req.url !== '/command') { respond(404, { ok: false, error: { code: 'NOT_FOUND', message: 'Unknown session endpoint.' } }); return; }
      if (closing) { respond(409, { ok: false, error: { code: 'CLOSED', message: 'The session is closing.' } }); return; }
      const abort = new AbortController();
      const disconnected = () => { if (!res.writableEnded) abort.abort(); };
      res.once('close', disconnected);
      try {
        const chunks: Buffer[] = []; let bytes = 0;
        for await (const chunk of req as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          if (bytes > 1_048_576) throw new BrowserError('INVALID_ARGUMENT', 'Session command exceeds 1 MiB.');
          chunks.push(chunk);
        }
        let data: unknown;
        // Decode once: a multibyte UTF-8 character can span chunk boundaries.
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new BrowserError('INVALID_ARGUMENT', 'Session commands must be valid JSON.'); }
        touch();
        if (typeof data === 'object' && data !== null && 'command' in data && data.command === 'health') {
          respond(200, { ok: true, result: { session: input.name, status: 'open', screenOnly: core!.screenOnly, capabilities: input.capabilities } }); return;
        }
        const command = parseCommand(data);
        if (command.command === 'close') {
          await close(async error => {
            if (res.destroyed || res.writableEnded) return;
            if (error) respond(400, { ok: false, error: publicError(error) }, true);
            else respond(200, { ok: true, result: { status: 'closed' } }, true);
            await waitForResponse(res);
          });
          return;
        }
        // Screen-only dispatch refuses (and journals) everything but screen/close itself.
        if (!core!.screenOnly) requireCapability(input.capabilities, command.command);
        const result = await executeCommand(core!, command, abort.signal, input.capabilities);
        if (!res.destroyed) respond(200, { ok: true, result });
      } catch (error) {
        if (!res.destroyed) respond(400, { ok: false, error: publicError(error) });
      } finally { res.off('close', disconnected); if (!closing) touch(); }
    });
    server.requestTimeout = 300_000; server.headersTimeout = 15_000;
    await new Promise<void>((resolve, reject) => { server!.once('error', reject); server!.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local listener');
    await writeFile(join(input.directory, 'session.json'), JSON.stringify({ name: input.name, cwd: resolve(process.cwd()), pid: process.pid, port: address.port, token, createdAt: new Date().toISOString(), optionsHash: input.optionsHash }), { mode: 0o600, flag: 'wx' });
    touch();
    process.send?.({ ready: true, ...(core.screenOnly ? { screenOnly: true } : { url: publicURL(core.page.url()) }) });
  } catch (error) {
    if (!shutdownRequested) process.send?.({ error: publicError(error) });
    await close(); process.exitCode = 1;
  }
});
