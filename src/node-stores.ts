import { readFileSync } from 'node:fs';
import type { DecisionCacheStore } from './cache-key.js';
import type { DecisionResult } from './decision.js';
import { redactSecrets } from './redact.js';
import { writeSecureFileSync } from './secure-fs.js';
import type { TrajectoryRecord, TrajectoryStore } from './trajectory.js';

function readJsonRecord<T>(filePath: string): Record<string, T> {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, T>;
  } catch {
    return {};
  }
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
    merged[key] = redactSecrets(result);
    this.data = merged;
    writeSecureFileSync(this.filePath, JSON.stringify(this.data, null, 2));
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
    this.records[key] = redactSecrets(record);
    writeSecureFileSync(this.filePath, JSON.stringify(this.records, null, 2));
  }
  delete(key: string): void {
    delete this.records[key];
    writeSecureFileSync(this.filePath, JSON.stringify(this.records, null, 2));
  }
}
