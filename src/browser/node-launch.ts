import { BrowserError, launchError } from '../errors.js';
import { gpuLaunchArgs } from '../gpu-lab.js';
import { assertPlaywrightCore } from '../playwright-core-version.js';
import { hasRedirectPolicy } from '../redirect-guard.js';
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

export async function launchBrowser<T>(
  options: BrowserLaunchOptions,
  createCore: (coreOptions: BrowserOptions, cleanup: () => Promise<void>, meta?: LaunchCoreMeta) => Promise<T>,
): Promise<T> {
  assertPlaywrightCore();
  if ([options.userDataDir, options.cdpEndpoint, options.wsEndpoint].filter(Boolean).length > 1) {
    throw new BrowserError('CONFIG', 'Choose only one persistent profile, CDP endpoint, or WebSocket endpoint.');
  }
  const name = options.browser ?? process.env.JEV_BROWSER ?? 'chromium';
  if (!['chromium', 'firefox', 'webkit'].includes(name)) {
    throw new BrowserError('CONFIG', 'Browser must be chromium, firefox or webkit.');
  }
  const { chromium, firefox, webkit } = await import('playwright-core');
  const type = { chromium, firefox, webkit }[name as 'chromium' | 'firefox' | 'webkit'];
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
    browserEngine: name as 'chromium' | 'firefox' | 'webkit',
    launchEvidence: redactLaunchEvidence(options),
  };
  const userContextOptions = {
    ...options.contextOptions,
    ...(options.storageState ? { storageState: options.storageState } : {}),
  };
  const policyActive = hasRedirectPolicy({
    allowedDomains: options.allowedDomains?.filter(Boolean) ?? [],
    safetyPolicy: options.safetyPolicy,
  });
  const contextOptions = {
    ...(policyActive && options.contextOptions?.serviceWorkers === undefined
      ? { serviceWorkers: 'block' as const }
      : {}),
    ...userContextOptions,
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
    const gpuArgs = (options.browser ?? 'chromium') === 'chromium' ? gpuLaunchArgs(options.gpu) : [];
    const mergedArgs = [...gpuArgs, ...(options.launchOptions?.args ?? [])];
    return type.launch({
      headless: options.headless ?? true,
      ...options.launchOptions,
      ...(mergedArgs.length ? { args: mergedArgs } : {}),
    });
  });
  try {
    const attached = !!(options.cdpEndpoint || options.wsEndpoint);
    const existing = attached ? browser.contexts()[0] : undefined;
    if (existing && Object.values(userContextOptions).some(value => value !== undefined)) {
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
