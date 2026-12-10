import { readFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { JsonFileDecisionCache, JsonFileTrajectoryStore } from '../node-stores.js';
import { FileAccess } from '../paths.js';
import { assertPlaywrightCore, playwrightCoreVersion } from '../playwright-core-version.js';
import { SqliteDecisionCache, SqliteTrajectoryStore, isSqlitePath } from '../sqlite-store.js';
import { launchBrowser } from './node-launch.js';
import { registerNodeRuntime } from './runtime-adapters.js';

let installed = false;

export function installNodeRuntime(): void {
  if (installed) return;
  installed = true;
  registerNodeRuntime({
    assertPlaywrightCore,
    playwrightCoreVersion,
    launchBrowser,
    createDecisionCacheStore: filePath =>
      isSqlitePath(filePath) ? new SqliteDecisionCache(filePath) : new JsonFileDecisionCache(filePath),
    createTrajectoryStore: filePath =>
      isSqlitePath(filePath) ? new SqliteTrajectoryStore(filePath) : new JsonFileTrajectoryStore(filePath),
    createFileAccess: (fileRoots, outputDir) =>
      new FileAccess(fileRoots ?? [process.cwd()], outputDir ?? '.jev-browser/artifacts'),
    appendFile: (filePath, data, options) => appendFile(filePath, data, options),
    readDomBundleFallback: () => readFileSync(new URL('../dom.bundle.cjs', import.meta.url), 'utf8'),
  });
}
