import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DecisionCacheStore } from './cache-key.js';
import type { DecisionResult } from './decision.js';
import type { TrajectoryRecord, TrajectoryStore } from './trajectory.js';

function readJsonRecord<T>(filePath: string): Record<string, T> {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, T>;
  } catch {
    return {};
  }
}

function writeJsonFileAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

export class JsonFileDecisionCache implements DecisionCacheStore {
  private data: Record<string, DecisionResult>;
  constructor(private readonly filePath: string) {
    this.data = readJsonRecord<DecisionResult>(filePath);
  }
  get(key: string): DecisionResult | undefined {
    const hit = this.data[key];
    return hit ? structuredClone(hit) : undefined;
  }
  set(key: string, result: DecisionResult): void {
    const merged: Record<string, DecisionResult> = { ...readJsonRecord<DecisionResult>(this.filePath), ...this.data };
    merged[key] = structuredClone(result);
    this.data = merged;
    writeJsonFileAtomic(this.filePath, this.data);
  }
}

export class JsonFileTrajectoryStore implements TrajectoryStore {
  private records: Record<string, TrajectoryRecord>;
  constructor(private readonly filePath: string) {
    this.records = readJsonRecord<TrajectoryRecord>(filePath);
  }
  get(key: string): TrajectoryRecord | undefined {
    const rec = this.records[key];
    return rec ? structuredClone(rec) : undefined;
  }
  set(key: string, record: TrajectoryRecord): void {
    this.records = { ...readJsonRecord<TrajectoryRecord>(this.filePath), ...this.records };
    this.records[key] = structuredClone(record);
    writeJsonFileAtomic(this.filePath, this.records);
  }
  delete(key: string): void {
    delete this.records[key];
    writeJsonFileAtomic(this.filePath, this.records);
  }
}
