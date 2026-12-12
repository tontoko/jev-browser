import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const TRANSIENT_ERROR_PATTERNS = [
  /timed out/i,
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EPIPE|ESOCKETTIMEDOUT|FETCH_ERROR)\b/,
  /\b(?:ERR_SOCKET_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)\b/,
  /\b(?:E429|E500|E502|E503|E504)\b/,
  /\b(?:429 Too Many Requests|500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i,
  /\bstatus code (?:429|500|502|503|504)\b/i,
  /\bsocket hang up\b/i,
];

const PERMANENT_ERROR_PATTERNS = [
  /\b(?:E401|E403|E404|ETARGET|ERESOLVE|EINVALIDPACKAGENAME|EJSONPARSE)\b/,
];

export function resolveNpmCacheDir(env = process.env, platform = process.platform, home = homedir()) {
  const configured = env.npm_config_cache || env.NPM_CONFIG_CACHE;
  if (configured) return resolve(configured);
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'npm-cache');
  }
  return join(home, '.npm');
}

export function buildNpmInstallArgs(npm, packages, { extraFlags = [], cacheDir } = {}) {
  const resolvedCache = cacheDir ?? resolveNpmCacheDir();
  return [
    npm,
    'install',
    '--prefer-offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--cache',
    resolvedCache,
    ...extraFlags,
    ...packages,
  ];
}

export function isTransientNpmError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (PERMANENT_ERROR_PATTERNS.some(pattern => pattern.test(message))) return false;
  return TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(message));
}

const defaultSleep = ms => new Promise(resolveTimer => setTimeout(resolveTimer, ms));

export async function runNpmInstall(
  runFn,
  npm,
  packages,
  {
    extraFlags = [],
    env = process.env,
    cacheDir,
    maxAttempts = 3,
    baseDelayMs = 1500,
    sleep = defaultSleep,
  } = {},
) {
  const resolvedCache = cacheDir ?? resolveNpmCacheDir(env);
  const args = buildNpmInstallArgs(npm, packages, { extraFlags, cacheDir: resolvedCache });
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await runFn(args);
    } catch (error) {
      if (attempt >= maxAttempts || !isTransientNpmError(error)) {
        throw error;
      }
      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      process.stderr.write(
        `npm install attempt ${attempt}/${maxAttempts} failed transiently; retrying in ${delayMs}ms...\n`,
      );
      await sleep(delayMs);
    }
  }
}
