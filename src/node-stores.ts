import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DecisionCacheStore } from './cache-key.js';
import type { DecisionResult } from './decision.js';
import type { TrajectoryRecord, TrajectoryStore } from './trajectory.js';

export class JsonFileDecisionCache implements DecisionCacheStore {
  private data: Record<string, DecisionResult>;
  constructor(private readonly filePath: string) {
    try { this.data = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, DecisionResult>; }
    catch { this.data = {}; }
  }
  get(key: string): DecisionResult | undefined {
    const hit = this.data[key];
    return hit ? structuredClone(hit) : undefined;
  }
  set(key: string, result: DecisionResult): void {
    let merged: Record<string, DecisionResult>;
    try { merged = { ...(JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, DecisionResult>), ...this.data }; }
    catch { merged = { ...this.data }; }
    merged[key] = structuredClone(result);
    this.data = merged;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }
}

export class JsonFileTrajectoryStore implements TrajectoryStore {
  private records: Record<string, TrajectoryRecord>;
  constructor(private readonly filePath: string) {
    try { this.records = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, TrajectoryRecord>; }
    catch { this.records = {}; }
  }
  get(key: string): TrajectoryRecord | undefined {
    const rec = this.records[key];
    return rec ? structuredClone(rec) : undefined;
  }
  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(this.records, null, 2), 'utf8');
    renameSync(tmp, this.filePath);
  }
  set(key: string, record: TrajectoryRecord): void {
    try { this.records = { ...(JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, TrajectoryRecord>), ...this.records }; }
    catch { /* fresh file */ }
    this.records[key] = structuredClone(record);
    this.persist();
  }
  delete(key: string): void {
    delete this.records[key];
    this.persist();
  }
}
