import { readFileSync, statSync } from 'node:fs';
import type { DecisionCacheStore } from './cache-key.js';
import type { DecisionResult } from './decision.js';
import { redactSecrets } from './redact.js';
import { writeSecureFileSync } from './secure-fs.js';
import type { TrajectoryRecord, TrajectoryStore } from './trajectory.js';

interface FileStamp {
  mtimeMs: number;
  size: number;
}

function readFileStamp(filePath: string): FileStamp | undefined {
  try {
    const stat = statSync(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return undefined;
  }
}

function sameFileStamp(a: FileStamp | undefined, b: FileStamp | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function readJsonRecord<T>(filePath: string): Record<string, T> {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, T>;
  } catch {
    return {};
  }
}

function readJsonWithStamp<T>(filePath: string): { data: Record<string, T>; stamp: FileStamp | undefined } {
  const stamp = readFileStamp(filePath);
  if (!stamp) return { data: {}, stamp: undefined };
  return { data: readJsonRecord<T>(filePath), stamp };
}

export class JsonFileDecisionCache implements DecisionCacheStore {
  private data: Record<string, DecisionResult>;
  private stamp: FileStamp | undefined;
  constructor(private readonly filePath: string) {
    const loaded = readJsonWithStamp<DecisionResult>(filePath);
    this.data = loaded.data;
    this.stamp = loaded.stamp;
  }
  get(key: string): DecisionResult | undefined {
    const hit = this.data[key];
    return hit ? structuredClone(hit) : undefined;
  }
  set(key: string, result: DecisionResult): void {
    const currentStamp = readFileStamp(this.filePath);
    if (!sameFileStamp(currentStamp, this.stamp)) {
      this.data = { ...readJsonRecord<DecisionResult>(this.filePath), ...this.data };
    }
    this.data[key] = redactSecrets(result);
    writeSecureFileSync(this.filePath, JSON.stringify(this.data));
    this.stamp = readFileStamp(this.filePath);
  }
}

export class JsonFileTrajectoryStore implements TrajectoryStore {
  private records: Record<string, TrajectoryRecord>;
  private stamp: FileStamp | undefined;
  constructor(private readonly filePath: string) {
    const loaded = readJsonWithStamp<TrajectoryRecord>(filePath);
    this.records = loaded.data;
    this.stamp = loaded.stamp;
  }
  get(key: string): TrajectoryRecord | undefined {
    const rec = this.records[key];
    return rec ? structuredClone(rec) : undefined;
  }
  set(key: string, record: TrajectoryRecord): void {
    const currentStamp = readFileStamp(this.filePath);
    if (!sameFileStamp(currentStamp, this.stamp)) {
      this.records = { ...readJsonRecord<TrajectoryRecord>(this.filePath), ...this.records };
    }
    this.records[key] = redactSecrets(record);
    writeSecureFileSync(this.filePath, JSON.stringify(this.records));
    this.stamp = readFileStamp(this.filePath);
  }
  delete(key: string): void {
    const currentStamp = readFileStamp(this.filePath);
    if (!sameFileStamp(currentStamp, this.stamp)) {
      this.records = { ...readJsonRecord<TrajectoryRecord>(this.filePath), ...this.records };
    }
    delete this.records[key];
    writeSecureFileSync(this.filePath, JSON.stringify(this.records));
    this.stamp = readFileStamp(this.filePath);
  }
}
