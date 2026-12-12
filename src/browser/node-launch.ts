import { BrowserError, launchError } from '../errors.js';
import { gpuLaunchArgs } from '../gpu-lab.js';
import { assertPlaywrightCore } from '../playwright-core-version.js';
import { checkStorageStateFreshness } from '../safety-policy.js';
import { redactLaunchEvidence } from '../screen.js';
import type { BrowserLaunchOptions, BrowserOptions } from '../types.js';
import type { LaunchCoreMeta } from './runtime-adapters.js';

export function stripLaunchOptions(options: BrowserLaunchOptions): Omit<BrowserOptions, 'page'> {
  const {
    cdpHeaders: _cdpHeaders,
    cdpEndpoint: _cdpEndpoint,
    wsEndpoint: _wsEndpoint,
    storageState: _storageState,
    contextOptions: _contextOptions,
    launchOptions: _launchOptions,
    userDataDir: _userDataDir,
    headless: _headless,
    browser: _browser,
    ...coreOptions
  } = options;
  return coreOptions;
}

export type ResolvedBrowserName = 'chromium' | 'firefox' | 'webkit';

export function resolveBrowserName(
  browser?: BrowserLaunchOptions['browser'],
  env: { JEV_BROWSER?: string } = process.env,
): ResolvedBrowserName {
  const name = browser ?? env.JEV_BROWSER ?? 'chromium';
  if (name === 'chromium' || name === 'firefox' || name === 'webkit') {
    return name;
  }
  throw new BrowserError('CONFIG', 'Browser must be chromium, firefox or webkit.');
}

export function buildLaunchArgs(
  browser: ResolvedBrowserName,
  options: Pick<BrowserLaunchOptions, 'gpu' | 'launchOptions'>,
): string[] {
  const gpuArgs = browser === 'chromium' ? gpuLaunchArgs(options.gpu) : [];
  return [...gpuArgs, ...(options.launchOptions?.args ?? [])];
}

export async function launchBrowser<T>(
  options: BrowserLaunchOptions,
  createCore: (coreOptions: BrowserOptions, cleanup: () => Promise<void>, meta?: LaunchCoreMeta) => Promise<T>,
): Promise<T> {
  assertPlaywrightCore();
  if ([options.userDataDir, options.cdpEndpoint, options.wsEndpoint].filter(Boolean).length > 1) {
    throw new BrowserError('CONFIG', 'Choose only one persistent profile, CDP endpoint, or WebSocket endpoint.');
  }
  const name = resolveBrowserName(options.browser);
  const { chromium, firefox, webkit } = await import('playwright-core');
  const type = { chromium, firefox, webkit }[name];
  const start = <R>(open: () => Promise<R>): Promise<R> =>
    open().catch(error => {
      throw launchError(error, name);
    });
  if (typeof options.storageState === 'string' && options.storageStateTtlMs !== undefined) {
    const check = checkStorageStateFreshness(options.storageState, options.storageStateTtlMs);
    if (!check.fresh) {
      throw new BrowserError(
        'CONFIG',
        check.exists
          ? `Saved storageState expired (age ${check.ageMs} ms > TTL ${check.ttlMs} ms): ${check.path}`
          : `Saved storageState file not found: ${check.path}`,
      );
    }
  }
  const coreBase = stripLaunchOptions(options);
  const launchMeta: LaunchCoreMeta = {
    browserEngine: name,
    launchEvidence: redactLaunchEvidence(options),
  };
  const contextOptions = {
    ...options.contextOptions,
    ...(options.storageState ? { storageState: options.storageState } : {}),
  };
  if (options.userDataDir) {
    const context = await start(() =>
      type.launchPersistentContext(options.userDataDir!, {
        ...contextOptions,
        headless: options.headless ?? true,
        ...options.launchOptions,
      }),
    );
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      return await createCore(
        { ...coreBase, captureDialogs: coreBase.captureDialogs ?? true, page },
        () => context.close(),
        launchMeta,
      );
    } catch (error) {
      await context.close();
      throw error;
    }
  }
  const browser = await start(() => {
    const headers = options.cdpHeaders;
    if (options.cdpEndpoint) {
      return headers
        ? chromium.connectOverCDP({ endpointURL: options.cdpEndpoint, headers })
        : chromium.connectOverCDP(options.cdpEndpoint);
    }
    if (options.wsEndpoint) {
      return headers ? type.connect({ wsEndpoint: options.wsEndpoint, headers }) : type.connect(options.wsEndpoint);
    }
    const mergedArgs = buildLaunchArgs(name, options);
    return type.launch({
      headless: options.headless ?? true,
      ...options.launchOptions,
      ...(mergedArgs.length ? { args: mergedArgs } : {}),
    });
  });
  try {
    const attached = !!(options.cdpEndpoint || options.wsEndpoint);
    const existing = attached ? browser.contexts()[0] : undefined;
    if (existing && Object.values(contextOptions).some(value => value !== undefined)) {
      throw new BrowserError(
        'CONFIG',
        'contextOptions and storageState cannot be applied to an existing browser context reached through cdpEndpoint or wsEndpoint. Remove them, or launch a new browser.',
      );
    }
    const context = existing ?? (await browser.newContext(contextOptions));
    const page = (attached && context.pages()[0]) || (await context.newPage());
    return await createCore(
      { ...coreBase, captureDialogs: coreBase.captureDialogs ?? true, page },
      () => browser.close(),
      launchMeta,
    );
  } catch (error) {
    await browser.close();
    throw error;
  }
}
