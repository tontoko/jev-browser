import type { DecisionCacheStore } from '../cache-key.js';
import { BrowserError } from '../errors.js';
import type { TrajectoryStore } from '../trajectory.js';
import type { BrowserLaunchOptions, BrowserOptions } from '../types.js';

export interface FileAccessLike {
  input(path: string): Promise<string>;
  outputPath(filename: string): Promise<string>;
  write(data: string | Buffer, filename: string | undefined, extension: string): Promise<string>;
}

export interface LaunchCoreMeta {
  browserEngine?: 'chromium' | 'firefox' | 'webkit';
  launchEvidence?: Record<string, unknown>;
}

export interface NodeRuntimeAdapter {
  assertPlaywrightCore(): void;
  playwrightCoreVersion(): string | undefined;
  launchBrowser<T>(
    options: BrowserLaunchOptions,
    createCore: (coreOptions: BrowserOptions, cleanup: () => Promise<void>, meta?: LaunchCoreMeta) => Promise<T>,
  ): Promise<T>;
  createDecisionCacheStore(filePath: string): DecisionCacheStore & { close?(): Promise<void> };
  createTrajectoryStore(filePath: string): TrajectoryStore & { close?(): Promise<void> };
  createFileAccess(fileRoots: string[] | undefined, outputDir: string | undefined): FileAccessLike;
  appendFile(filePath: string, data: string, options: { encoding: 'utf8'; mode: number }): Promise<void>;
  readDomBundleFallback(): string;
}

let nodeRuntime: NodeRuntimeAdapter | undefined;

export function registerNodeRuntime(adapter: NodeRuntimeAdapter): void {
  nodeRuntime = adapter;
}

export function getNodeRuntime(): NodeRuntimeAdapter | undefined {
  return nodeRuntime;
}

export function requireNodeRuntime(feature: string): NodeRuntimeAdapter {
  if (!nodeRuntime) {
    throw new BrowserError(
      'CONFIG',
      `${feature} requires the Node.js entrypoint (@tontoko/jev-browser), not the Workers runtime.`,
    );
  }
  return nodeRuntime;
}

export function unavailableFileAccess(): FileAccessLike {
  const deny = async (): Promise<never> => {
    throw new BrowserError('FILE_ACCESS_DENIED', 'Local file access is not available in the Workers runtime.');
  };
  return { input: deny, outputPath: deny, write: deny };
}
