import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { describe } from 'node:test';
import { JsonFileDecisionCache, JsonFileTrajectoryStore } from '../dist/node-stores.js';
import { SqliteDecisionCache, SqliteTrajectoryStore } from '../dist/sqlite-store.js';

function makeDecision(model, choice) {
  return { model, answers: { q: { choice, confidence: 0.9 } } };
}

function makeTrajectory(key, instruction) {
  return {
    version: 1,
    key,
    instruction,
    startRoute: 'https://app.example.test/start',
    steps: [],
    recordedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('SQLite prepared statements, indexes, and one-time permission hardening', () => {
  test('EXPLAIN QUERY PLAN uses idx_decision_cache_updated_at and idx_trajectories_updated_at without temp sorts', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jev-sqlite-plan-'));
    const cachePath = path.join(dir, 'cache.sqlite');
    const trajPath = path.join(dir, 'traj.sqlite');
    const cache = new SqliteDecisionCache(cachePath);
    const traj = new SqliteTrajectoryStore(trajPath);
    try {
      await cache.set('k1', makeDecision('m1', 'a'));
      await traj.set('t1', makeTrajectory('t1', 'first'));
    } finally {
      await cache.close();
      await traj.close();
    }

    const cacheDb = new DatabaseSync(cachePath);
    const trajDb = new DatabaseSync(trajPath);
    try {
      const cachePrunePlan = cacheDb
        .prepare('EXPLAIN QUERY PLAN DELETE FROM decision_cache WHERE updated_at < ?')
        .all(Date.now())
        .map(row => String(row.detail))
        .join(' | ');
      assert.ok(
        cachePrunePlan.includes('idx_decision_cache_updated_at'),
        `expected decision_cache prune to use idx_decision_cache_updated_at, got: ${cachePrunePlan}`,
      );

      const trajPrunePlan = trajDb
        .prepare('EXPLAIN QUERY PLAN DELETE FROM trajectories WHERE updated_at < ?')
        .all(Date.now())
        .map(row => String(row.detail))
        .join(' | ');
      assert.ok(
        trajPrunePlan.includes('idx_trajectories_updated_at'),
        `expected trajectories prune to use idx_trajectories_updated_at, got: ${trajPrunePlan}`,
      );

      const trajListPlan = trajDb
        .prepare('EXPLAIN QUERY PLAN SELECT payload FROM trajectories ORDER BY updated_at DESC')
        .all()
        .map(row => String(row.detail))
        .join(' | ');
      assert.ok(
        trajListPlan.includes('idx_trajectories_updated_at'),
        `expected trajectories list to use idx_trajectories_updated_at, got: ${trajListPlan}`,
      );
      assert.equal(
        trajListPlan.includes('TEMP B-TREE'),
        false,
        `expected trajectories list to avoid temp B-tree sort, got: ${trajListPlan}`,
      );
    } finally {
      cacheDb.close();
      trajDb.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    }
  });

  test('SQLite stores reuse cached statements across operations, redact secrets, and close cleanly', async () => {
    const cache = new SqliteDecisionCache(':memory:');
    const traj = new SqliteTrajectoryStore(':memory:');
    try {
      const secret = 'sk_live_51AbCdEfGhIjKlMnOpQrStUv';
      await cache.set('k1', makeDecision(`m-${secret}`, 'a'));
      await cache.set('k2', makeDecision('m2', 'b'));
      assert.equal(await cache.count(), 2);
      const hit = await cache.get('k1');
      assert.ok(hit);
      assert.equal(hit.model.includes(secret), false);
      assert.equal((await cache.get('k2'))?.answers.q.choice, 'b');

      await traj.set('t1', makeTrajectory('t1', `first ${secret}`));
      await new Promise(resolve => setTimeout(resolve, 10));
      await traj.set('t2', makeTrajectory('t2', 'second'));
      assert.equal(await traj.count(), 2);
      const listed = await traj.list();
      assert.equal(listed.length, 2);
      assert.equal(listed[0]?.key, 't2');
      assert.equal(listed[1]?.key, 't1');
      assert.equal(listed[1]?.instruction.includes(secret), false);

      await traj.delete('t1');
      assert.equal(await traj.count(), 1);
      assert.equal(await traj.get('t1'), undefined);
      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(await traj.prune(1), 1);
      assert.equal(await traj.count(), 0);
    } finally {
      await cache.close();
      await cache.close();
      await traj.close();
      await traj.close();
    }

    await assert.rejects(() => cache.get('k1'), /SqliteDecisionCache is closed/);
    await assert.rejects(() => traj.get('t1'), /SqliteTrajectoryStore is closed/);
  });

  test('SQLite stores harden DB and WAL/SHM permissions on open and first write only, skipping per-write chmod', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jev-sqlite-perm-'));
    const cachePath = path.join(dir, 'cache.sqlite');
    const trajPath = path.join(dir, 'traj.sqlite');
    const cache = new SqliteDecisionCache(cachePath);
    const traj = new SqliteTrajectoryStore(trajPath);
    try {
      await cache.set('k1', makeDecision('m1', 'a'));
      await traj.set('t1', makeTrajectory('t1', 'one'));

      if (process.platform !== 'win32') {
        for (const dbPath of [cachePath, trajPath]) {
          assert.equal(statSync(dbPath).mode & 0o777, 0o600);
          for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
            if (existsSync(sidecar)) {
              assert.equal(statSync(sidecar).mode & 0o777, 0o600);
            }
          }
          // Relax permissions after the first write; subsequent writes must NOT re-run chmodSync.
          chmodSync(dbPath, 0o644);
          if (existsSync(`${dbPath}-wal`)) chmodSync(`${dbPath}-wal`, 0o644);
        }

        await cache.set('k2', makeDecision('m2', 'b'));
        await traj.set('t2', makeTrajectory('t2', 'two'));

        for (const dbPath of [cachePath, trajPath]) {
          assert.equal(
            statSync(dbPath).mode & 0o777,
            0o644,
            `expected subsequent set() to skip hardenFilePermissionsSync on ${path.basename(dbPath)}`,
          );
          if (existsSync(`${dbPath}-wal`)) {
            assert.equal(
              statSync(`${dbPath}-wal`).mode & 0o777,
              0o644,
              `expected subsequent set() to skip hardenFilePermissionsSync on ${path.basename(dbPath)}-wal`,
            );
          }
        }
      }
    } finally {
      await cache.close();
      await traj.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
    }
  });
});

describe('JSON file stores mtime/size validation and compact serialization', () => {
  test('JsonFileDecisionCache skips disk re-read when mtimeMs and size match, merges external updates when metadata changes, and writes compact JSON', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jev-json-cache-'));
    try {
      const filePath = path.join(dir, 'cache.json');
      const fixedSec = 1_700_000_000;
      const secret = 'sk_live_51AbCdEfGhIjKlMnOpQrStUv';

      // Seed an existing file with an integer-second mtime so utimesSync can reproduce it exactly.
      const initial = new JsonFileDecisionCache(filePath);
      initial.set('k1', makeDecision(`m-${secret}`, 'a'));
      const raw1 = readFileSync(filePath, 'utf8');
      assert.equal(raw1.includes('\n'), false, 'cache.json must be compact single-line JSON');
      assert.equal(raw1.includes(secret), false, 'cache.json must redact secrets');
      if (process.platform !== 'win32') {
        assert.equal(statSync(filePath).mode & 0o777, 0o600);
      }
      utimesSync(filePath, fixedSec, fixedSec);
      const st1 = statSync(filePath);

      // Construct store observing the exact fixedSec stamp, then forge an external edit with
      // identical byte size and identical mtimeMs: cache.set must skip re-reading disk.
      const cache = new JsonFileDecisionCache(filePath);
      const forged = raw1.replace('"k1"', '"x1"');
      assert.equal(Buffer.byteLength(forged, 'utf8'), st1.size);
      writeFileSync(filePath, forged, 'utf8');
      utimesSync(filePath, fixedSec, fixedSec);
      const stForged = statSync(filePath);
      assert.equal(stForged.mtimeMs, st1.mtimeMs);
      assert.equal(stForged.size, st1.size);

      cache.set('k2', makeDecision('m2', 'b'));
      const afterSkip = JSON.parse(readFileSync(filePath, 'utf8'));
      assert.equal(Object.hasOwn(afterSkip, 'x1'), false, 'unchanged mtimeMs+size must skip disk re-read');
      assert.equal(afterSkip.k1.answers.q.choice, 'a');
      assert.equal(afterSkip.k2.answers.q.choice, 'b');

      // External update that changes file size/mtimeMs must be detected and merged.
      const onDisk = JSON.parse(readFileSync(filePath, 'utf8'));
      onDisk.ext = makeDecision('m-ext', 'z');
      writeFileSync(filePath, JSON.stringify(onDisk), 'utf8');
      cache.set('k3', makeDecision('m3', 'c'));

      const raw3 = readFileSync(filePath, 'utf8');
      assert.equal(raw3.includes('\n'), false);
      const parsed3 = JSON.parse(raw3);
      assert.equal(parsed3.ext?.answers.q.choice, 'z', 'external update must be merged when metadata changes');
      assert.equal(parsed3.k3?.answers.q.choice, 'c');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('JsonFileTrajectoryStore skips unchanged disk reads, merges external edits, supports delete(), writes compact JSON, and stays compatible with export-playwright', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jev-json-traj-'));
    try {
      const filePath = path.join(dir, 'trajectories.json');
      const fixedSec = 1_700_000_000;
      const secret = 'AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe';

      const initial = new JsonFileTrajectoryStore(filePath);
      initial.set('t1', makeTrajectory('t1', `Run ${secret}`));
      const raw1 = readFileSync(filePath, 'utf8');
      assert.equal(raw1.includes('\n'), false, 'trajectories.json must be compact single-line JSON');
      assert.equal(raw1.includes(secret), false, 'trajectories.json must redact secrets');
      if (process.platform !== 'win32') {
        assert.equal(statSync(filePath).mode & 0o777, 0o600);
      }
      utimesSync(filePath, fixedSec, fixedSec);
      const st1 = statSync(filePath);

      // Construct store observing the exact fixedSec stamp, then forge an identical mtimeMs + size edit.
      const store = new JsonFileTrajectoryStore(filePath);
      const forged = raw1.replace('"t1":', '"x1":');
      assert.equal(Buffer.byteLength(forged, 'utf8'), st1.size);
      writeFileSync(filePath, forged, 'utf8');
      utimesSync(filePath, fixedSec, fixedSec);
      const stForged = statSync(filePath);
      assert.equal(stForged.mtimeMs, st1.mtimeMs);
      assert.equal(stForged.size, st1.size);

      store.set('t2', makeTrajectory('t2', 'Second run'));
      const afterSkip = JSON.parse(readFileSync(filePath, 'utf8'));
      assert.equal(Object.hasOwn(afterSkip, 'x1'), false, 'unchanged mtimeMs+size must skip disk re-read');
      assert.equal(afterSkip.t1.key, 't1');
      assert.equal(afterSkip.t2.key, 't2');

      // External update changes metadata -> must be merged on next set() and preserved across delete().
      const onDisk = JSON.parse(readFileSync(filePath, 'utf8'));
      onDisk.ext = makeTrajectory('ext', 'External run');
      writeFileSync(filePath, JSON.stringify(onDisk), 'utf8');
      store.delete('t2');

      const rawAfterDelete = readFileSync(filePath, 'utf8');
      assert.equal(rawAfterDelete.includes('\n'), false);
      const parsedAfterDelete = JSON.parse(rawAfterDelete);
      assert.equal(Object.hasOwn(parsedAfterDelete, 't2'), false);
      assert.equal(parsedAfterDelete.ext?.instruction, 'External run');
      assert.equal(parsedAfterDelete.t1?.key, 't1');

      // Compact JSON remains readable by `jev-browser export-playwright`.
      const exported = execFileSync(process.execPath, ['dist/cli.js', 'export-playwright', filePath, 't1'], {
        encoding: 'utf8',
        env: { ...process.env, JEV_API_KEY: '', TYPESAFE_API_KEY: '' },
      });
      assert.ok(exported.includes('test('));
      assert.equal(exported.includes(secret), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
