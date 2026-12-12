import { chromium, firefox, webkit } from 'playwright-core';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI_FILE = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const DEFAULT_CLI_TIMEOUT_MS = 45_000;
const DEFAULT_CLI_KILL_GRACE_MS = 2_000;

export function engine(pick) {
  const requests = [];
  return { requests, async decide(request, options = {}) {
    options.signal?.throwIfAborted();
    requests.push(structuredClone(request));
    const answers = {};
    for (const [name, question] of Object.entries(request.questions)) {
      const result = await pick(question, request, name);
      const choice = typeof result === 'string' ? result : Object.entries(question.criteria)
        .find(([, candidate]) => result(candidate))?.[0] ?? '__none__';
      answers[name] = { choice, confidence: 0.95 };
    }
    return { answers, model: 'deterministic-test-engine', elapsedMs: 0 };
  }};
}
export const select = predicate => engine(() => candidate => candidate && typeof candidate === 'object' && predicate(candidate));
export function apiResult(request, pick = q => Object.keys(q.criteria)[0]) {
  return { model: 'jev-test', answers: Object.fromEntries(Object.entries(request.questions).map(([name,q]) => {
    const choice = pick(q, name, request);
    return [name, { type:'choice', choice, confidence:0.95,
      probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k===choice?1:0])) }];
  })), usage: {input_tokens:10,output_tokens:1} };
}
export async function httpServer(handler) {
  const server = createServer(handler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {url:`http://127.0.0.1:${server.address().port}`, async close(){
    server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  }};
}
export async function fixtureBrowser() {
  return ({chromium,firefox,webkit}[process.env.JEV_BROWSER ?? 'chromium']).launch({headless:true});
}

export async function createSessionDir(t, prefix = 'jev-session-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t?.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  return dir;
}

export async function runCli(args, options = {}) {
  const {
    cwd = REPO_ROOT,
    env = {},
    input,
    timeoutMs = DEFAULT_CLI_TIMEOUT_MS,
    killGraceMs = DEFAULT_CLI_KILL_GRACE_MS,
    t,
    sessionDir,
  } = options;
  let resolvedSessionDir;
  if (sessionDir === true) {
    if (!t) throw new Error('runCli({ sessionDir: true }) requires a test context t for cleanup.');
    resolvedSessionDir = await createSessionDir(t, 'jev-cli-session-');
  } else if (typeof sessionDir === 'string') {
    resolvedSessionDir = sessionDir;
  }
  const childEnv = {
    ...process.env,
    JEV_API_KEY: '',
    TYPESAFE_API_KEY: '',
    ...env,
    ...(resolvedSessionDir ? { JEV_SESSION_DIR: resolvedSessionDir } : {}),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_FILE, ...args], {
      cwd,
      env: childEnv,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer;
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, killGraceMs);
      killTimer.unref?.();
      if (!settled) {
        settled = true;
        reject(new Error(`CLI command timed out after ${timeoutMs}ms: ${args.join(' ')}`));
      }
    }, timeoutMs);
    child.once('error', error => {
      clearTimers();
      if (!settled) { settled = true; reject(error); }
    });
    child.once('close', code => {
      clearTimers();
      if (!settled) {
        settled = true;
        let output;
        try { output = JSON.parse(stdout); } catch { output = undefined; }
        resolve({ code, stdout, stderr, output, sessionDir: resolvedSessionDir });
      }
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

export async function waitUntil(predicate, { timeoutMs = 5_000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (true) {
    try {
      const value = await predicate();
      if (value) return value;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const suffix = lastError ? `: ${lastError instanceof Error ? lastError.message : String(lastError)}` : '';
      throw new Error(`waitUntil timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

export function sharedBrowser() {
  let browserPromise;
  const get = () => {
    browserPromise ??= fixtureBrowser();
    return browserPromise;
  };
  return {
    get,
    async newContext(t, options = {}) {
      const browser = await get();
      const context = await browser.newContext(options);
      t?.after(async () => { await context.close().catch(() => undefined); });
      return context;
    },
    async newPage(t, contextOptions = {}) {
      const context = await this.newContext(t, contextOptions);
      const page = await context.newPage();
      return { context, page };
    },
    async close() {
      if (!browserPromise) return;
      const pending = browserPromise;
      browserPromise = undefined;
      const browser = await pending.catch(() => undefined);
      await browser?.close().catch(() => undefined);
    },
  };
}

// Follow the actual wire reference; fixtures do not fabricate omitted source data.
export function semanticCandidates(question, request) {
  const sources=new Map((request.state?.page?.sources??[]).map(source=>[source.id,source]));
  return Object.entries(question.criteria).map(([id,candidate])=>[id,sources.get(candidate?.sourceId)??candidate]);
}
