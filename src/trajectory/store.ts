import type { FrameDescriptor } from '../frame-identity.js';
import type { ActionKind } from '../types.js';

export interface SemanticLocatorSpec {
  frame: number;
  frameDescriptor?: FrameDescriptor;
  role: string;
  name: string;
  tag: string;
  inputType?: string;
  fieldName?: string;
  formName?: string;
  /** Normalized surrounding context (dynamic dates/UUIDs/tokens stripped). */
  context?: string;
}

export interface TrajectoryStep {
  route: string;
  /** Passive normalized structural fingerprint (route + headings + form field names) to prevent wrong-page clicks. */
  fingerprint?: string;
  kind: ActionKind;
  locator?: SemanticLocatorSpec;
  /** Input path from options.values (e.g. '/customer/email') or quoted_N key. Never stores private literals. */
  valueKey?: string;
  option?: { label: string; value: string };
  options?: { label: string; value: string }[];
  key?: 'Enter';
  direction?: 'up' | 'down';
}

export interface TrajectoryRecord {
  version: 1;
  key: string;
  instruction: string;
  startRoute: string;
  steps: TrajectoryStep[];
  recordedAt: string;
}

export interface TrajectoryStore {
  get(key: string): Promise<TrajectoryRecord | undefined> | TrajectoryRecord | undefined;
  set(key: string, record: TrajectoryRecord): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
}

export class MemoryTrajectoryStore implements TrajectoryStore {
  private readonly records = new Map<string, TrajectoryRecord>();
  get(key: string): TrajectoryRecord | undefined {
    const rec = this.records.get(key);
    return rec ? structuredClone(rec) : undefined;
  }
  set(key: string, record: TrajectoryRecord): void {
    this.records.set(key, structuredClone(record));
  }
  delete(key: string): void {
    this.records.delete(key);
  }
  get size(): number { return this.records.size; }
}
