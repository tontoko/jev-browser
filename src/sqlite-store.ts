import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DecisionCacheStore } from './cache-key.js';
import type { DecisionResult } from './decision.js';
import { redactSecrets } from './redact.js';
import { hardenFilePermissionsSync } from './secure-fs.js';
import type { TrajectoryRecord, TrajectoryStore } from './trajectory.js';

interface SqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): unknown;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabase;
}

const SQLITE_EXT_RE = /\.(?:sqlite3?|db)$/i;

/** Returns true when a file path uses a SQLite extension (.sqlite, .sqlite3, .db). */
export const isSqlitePath = (filePath: string): boolean => SQLITE_EXT_RE.test(filePath.trim());

async function openWalDatabase(filePath: string): Promise<SqliteDatabase> {
  if (filePath !== ':memory:') mkdirSync(dirname(filePath), { recursive: true });
  const sqlite = await import('node:sqlite') as unknown as NodeSqliteModule;
  const db = new sqlite.DatabaseSync(filePath);
  if (filePath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    hardenFilePermissionsSync(filePath);
  }
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

interface DecisionCacheHandle {
  db: SqliteDatabase;
  getStmt: SqliteStatement;
  setStmt: SqliteStatement;
  countStmt: SqliteStatement;
  pruneStmt: SqliteStatement;
}

interface TrajectoryStoreHandle {
  db: SqliteDatabase;
  getStmt: SqliteStatement;
  setStmt: SqliteStatement;
  listStmt: SqliteStatement;
  deleteStmt: SqliteStatement;
  countStmt: SqliteStatement;
  pruneStmt: SqliteStatement;
}

/**
 * ACID, multi-process-safe decision cache backed by Node.js built-in `node:sqlite` (WAL mode).
 * Zero external dependencies; safe for parallel Playwright CI workers sharing one cache file.
 */
export class SqliteDecisionCache implements DecisionCacheStore {
  private handlePromise?: Promise<DecisionCacheHandle>;
  private closed = false;
  private sidecarsHardened: boolean;

  constructor(private readonly filePath: string) {
    this.sidecarsHardened = filePath === ':memory:';
  }

  private async handle(): Promise<DecisionCacheHandle> {
    if (this.closed) throw new Error('SqliteDecisionCache is closed.');
    if (!this.handlePromise) {
      this.handlePromise = openWalDatabase(this.filePath).then(db => {
        db.exec(
          'CREATE TABLE IF NOT EXISTS decision_cache (cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);' +
          'CREATE INDEX IF NOT EXISTS idx_decision_cache_updated_at ON decision_cache(updated_at);',
        );
        return {
          db,
          getStmt: db.prepare('SELECT payload FROM decision_cache WHERE cache_key = ?'),
          setStmt: db.prepare('INSERT OR REPLACE INTO decision_cache (cache_key, payload, updated_at) VALUES (?, ?, ?)'),
          countStmt: db.prepare('SELECT COUNT(*) AS n FROM decision_cache'),
          pruneStmt: db.prepare('DELETE FROM decision_cache WHERE updated_at < ?'),
        };
      });
    }
    return this.handlePromise;
  }

  async get(key: string): Promise<DecisionResult | undefined> {
    const { getStmt } = await this.handle();
    const row = getStmt.get(key);
    if (!row || typeof row.payload !== 'string') return undefined;
    try { return JSON.parse(row.payload) as DecisionResult; } catch { return undefined; }
  }

  async set(key: string, result: DecisionResult): Promise<void> {
    const { setStmt } = await this.handle();
    setStmt.run(key, JSON.stringify(redactSecrets(result)), Date.now());
    if (!this.sidecarsHardened) {
      this.sidecarsHardened = true;
      hardenFilePermissionsSync(this.filePath);
    }
  }

  async count(): Promise<number> {
    const { countStmt } = await this.handle();
    const row = countStmt.get();
    return typeof row?.n === 'number' ? row.n : 0;
  }

  /** Remove cache entries older than `maxAgeMs` milliseconds. Returns deleted row count. */
  async prune(maxAgeMs: number): Promise<number> {
    const { pruneStmt } = await this.handle();
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    const res = pruneStmt.run(cutoff) as { changes?: number };
    return typeof res?.changes === 'number' ? res.changes : 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = this.handlePromise;
    this.handlePromise = undefined;
    const handle = await pending?.catch(() => undefined);
    handle?.db.close();
  }
}

/**
 * ACID, multi-process-safe semantic trajectory store backed by Node.js built-in `node:sqlite` (WAL mode).
 * Zero external dependencies; safe for parallel Playwright CI workers recording & replaying simultaneously.
 */
export class SqliteTrajectoryStore implements TrajectoryStore {
  private handlePromise?: Promise<TrajectoryStoreHandle>;
  private closed = false;
  private sidecarsHardened: boolean;

  constructor(private readonly filePath: string) {
    this.sidecarsHardened = filePath === ':memory:';
  }

  private async handle(): Promise<TrajectoryStoreHandle> {
    if (this.closed) throw new Error('SqliteTrajectoryStore is closed.');
    if (!this.handlePromise) {
      this.handlePromise = openWalDatabase(this.filePath).then(db => {
        db.exec(
          'CREATE TABLE IF NOT EXISTS trajectories (traj_key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);' +
          'CREATE INDEX IF NOT EXISTS idx_trajectories_updated_at ON trajectories(updated_at);',
        );
        return {
          db,
          getStmt: db.prepare('SELECT payload FROM trajectories WHERE traj_key = ?'),
          setStmt: db.prepare('INSERT OR REPLACE INTO trajectories (traj_key, payload, updated_at) VALUES (?, ?, ?)'),
          listStmt: db.prepare('SELECT payload FROM trajectories ORDER BY updated_at DESC'),
          deleteStmt: db.prepare('DELETE FROM trajectories WHERE traj_key = ?'),
          countStmt: db.prepare('SELECT COUNT(*) AS n FROM trajectories'),
          pruneStmt: db.prepare('DELETE FROM trajectories WHERE updated_at < ?'),
        };
      });
    }
    return this.handlePromise;
  }

  async get(key: string): Promise<TrajectoryRecord | undefined> {
    const { getStmt } = await this.handle();
    const row = getStmt.get(key);
    if (!row || typeof row.payload !== 'string') return undefined;
    try { return JSON.parse(row.payload) as TrajectoryRecord; } catch { return undefined; }
  }

  async set(key: string, record: TrajectoryRecord): Promise<void> {
    const { setStmt } = await this.handle();
    setStmt.run(key, JSON.stringify(redactSecrets(record)), Date.now());
    if (!this.sidecarsHardened) {
      this.sidecarsHardened = true;
      hardenFilePermissionsSync(this.filePath);
    }
  }

  async list(): Promise<TrajectoryRecord[]> {
    const { listStmt } = await this.handle();
    const rows = listStmt.all();
    const out: TrajectoryRecord[] = [];
    for (const row of rows) {
      if (typeof row.payload !== 'string') continue;
      try { out.push(JSON.parse(row.payload) as TrajectoryRecord); } catch { /* ignore corrupt */ }
    }
    return out;
  }

  async delete(key: string): Promise<void> {
    const { deleteStmt } = await this.handle();
    deleteStmt.run(key);
  }

  async count(): Promise<number> {
    const { countStmt } = await this.handle();
    const row = countStmt.get();
    return typeof row?.n === 'number' ? row.n : 0;
  }

  /** Remove trajectory entries older than `maxAgeMs` milliseconds. Returns deleted row count. */
  async prune(maxAgeMs: number): Promise<number> {
    const { pruneStmt } = await this.handle();
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    const res = pruneStmt.run(cutoff) as { changes?: number };
    return typeof res?.changes === 'number' ? res.changes : 0;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = this.handlePromise;
    this.handlePromise = undefined;
    const handle = await pending?.catch(() => undefined);
    handle?.db.close();
  }
}
