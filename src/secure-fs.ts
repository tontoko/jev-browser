import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Owner read/write only (`rw-------`) on POSIX filesystems. */
export const OWNER_ONLY_FILE_MODE = 0o600;

function chmodBestEffortSync(filePath: string, mode = OWNER_ONLY_FILE_MODE): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(filePath, mode);
  } catch {
    // Best-effort: target file may not exist yet (e.g. SQLite -wal/-shm) or filesystem may not support POSIX chmod.
  }
}

/**
 * Atomically writes UTF-8 content to `filePath` via a sibling temp file with owner-only `0o600`
 * permissions on POSIX systems, then renames into place.
 */
export function writeSecureFileSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: OWNER_ONLY_FILE_MODE });
    chmodBestEffortSync(tmp, OWNER_ONLY_FILE_MODE);
    renameSync(tmp, filePath);
    chmodBestEffortSync(filePath, OWNER_ONLY_FILE_MODE);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failures and rethrow the original write/rename error.
    }
    throw error;
  }
}

/**
 * Best-effort POSIX `0o600` permission hardening for a file and any SQLite WAL/SHM sidecar files.
 * No-op on Windows (`process.platform === 'win32'`) or SQLite `:memory:` databases.
 */
export function hardenFilePermissionsSync(filePath: string): void {
  if (process.platform === 'win32' || filePath === ':memory:') return;
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    chmodBestEffortSync(candidate, OWNER_ONLY_FILE_MODE);
  }
}
