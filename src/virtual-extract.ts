import type { ElementHandle, Frame, JSHandle, Page } from 'playwright-core';
import type * as DOM from './dom.js';
import { BrowserError } from './errors.js';
import { capture, domCallFast, ensureDom, scopeHandles, type Captured, type Scope } from './observation.js';
import type { ExtractOptions, RecordEvidence, Snapshot, TextEvidence } from './types.js';

const DEFAULT_MAX_SCROLL_STEPS = 20;
const HARD_MAX_SCROLL_STEPS = 100;

interface VirtualContainerHandle {
  frameIndex: number;
  frame: Frame;
  handle: ElementHandle<Element>;
  initialScrollTop: number;
}

export interface VirtualExtractCaptureOptions {
  scope?: Scope;
  recordsScope?: string;
  exclude?: string[];
  maxElements: number;
  maxTexts: number;
}

export interface VirtualExtractOperation {
  signal: AbortSignal;
  deadline: number;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function resolveMaxScrollSteps(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_MAX_SCROLL_STEPS;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new BrowserError('INVALID_ARGUMENT', 'maxScrollSteps must be a positive integer.');
  }
  return Math.min(raw, HARD_MAX_SCROLL_STEPS);
}

function recordDedupKey(record: RecordEvidence, textMap: Map<string, TextEvidence>): string {
  if (record.posInSet !== undefined) return `pos:${record.frame}:${record.posInSet}`;
  if (record.rowIndex !== undefined) return `row:${record.frame}:${record.rowIndex}`;
  const rowTexts = record.textIds
    .map(id => textMap.get(id))
    .filter((entry): entry is TextEvidence => !!entry)
    .map(entry => `${entry.role}:${entry.attribute ?? ''}:${normalizeText(entry.text)}`)
    .join('\u001f');
  return `fp:${record.frame}:${normalizeText(record.context)}\u001e${rowTexts}`;
}

function nonRecordTextKey(text: TextEvidence): string {
  return `${text.frame}|${text.role}|${text.attribute ?? ''}|${text.text}|${text.context}|${String(text.value ?? '')}`;
}

async function discoverContainers(
  initial: Captured,
  captureOptions: VirtualExtractCaptureOptions,
  owned: JSHandle[],
): Promise<{ containers: VirtualContainerHandle[]; declaredTotal?: number }> {
  const containers: VirtualContainerHandle[] = [];
  let declaredTotal: number | undefined;

  for (const [frameIndex, entry] of initial.frames) {
    const frame = entry.frame;
    if (frame.isDetached()) continue;
    const roots = captureOptions.scope ? await scopeHandles(frame, captureOptions.scope) : undefined;
    if (roots) owned.push(...roots);
    const recordRoots = captureOptions.recordsScope
      ? ((await frame.locator(`css=${captureOptions.recordsScope}`).elementHandles()) as ElementHandle<Element>[])
      : undefined;
    if (recordRoots) owned.push(...recordRoots);
    const excluded = captureOptions.exclude?.length
      ? ((await Promise.all(captureOptions.exclude.map(selector => frame.locator(`css=${selector}`).elementHandles()))).flat() as ElementHandle<Element>[])
      : undefined;
    if (excluded) owned.push(...excluded);

    await ensureDom(frame);
    const call = domCallFast(
      'args',
      `return JevDOM.virtualContainers(args.roots, args.recordRoots, args.excluded);`,
    ) as (args: { roots?: Element[]; recordRoots?: Element[]; excluded?: Element[] }) => ReturnType<typeof DOM.virtualContainers>;
    const result = await frame.evaluateHandle(call, { roots, recordRoots, excluded });
    owned.push(result);
    const [declared, listHandle] = await Promise.all([
      result.evaluate(r => r.declaredTotal),
      result.getProperty('containers'),
    ]);
    owned.push(listHandle);
    if (declared !== undefined) {
      declaredTotal = declaredTotal === undefined ? declared : Math.max(declaredTotal, declared);
    }
    const props = await listHandle.getProperties();
    for (const prop of props.values()) {
      owned.push(prop);
      const element = prop.asElement() as ElementHandle<Element> | null;
      if (!element) continue;
      const initialScrollTop = await element.evaluate(el => el.scrollTop).catch(() => 0);
      containers.push({ frameIndex, frame, handle: element, initialScrollTop });
    }
  }

  return { containers, declaredTotal };
}

async function waitAnimationFrame(frame: Frame): Promise<void> {
  await frame
    .evaluate(() => new Promise<void>(resolve => { requestAnimationFrame(() => setTimeout(resolve, 0)); }))
    .catch(() => undefined);
}

/**
 * Bounded viewport-by-viewport scroll collection for virtualized record containers.
 * Restores every container's scrollTop in a finally block and deduplicates records across windows.
 */
export async function collectVirtualizedSnapshot(
  page: Page,
  initial: Captured,
  captureOptions: VirtualExtractCaptureOptions,
  extractOptions: ExtractOptions,
  limits: { maxTexts: number; maxCandidates: number },
  operation: VirtualExtractOperation,
): Promise<Snapshot> {
  const maxScrollSteps = resolveMaxScrollSteps(extractOptions.maxScrollSteps);
  if (initial.data.recordInventoryComplete !== false || extractOptions.collectVirtualized === false) {
    return initial.data;
  }

  const owned: JSHandle[] = [];
  let containers: VirtualContainerHandle[] = [];
  let declaredTotal: number | undefined;
  try {
    const discovered = await discoverContainers(initial, captureOptions, owned);
    containers = discovered.containers;
    declaredTotal = discovered.declaredTotal;
    if (!containers.length) return initial.data;

    const mergedTexts: TextEvidence[] = [];
    const mergedRecords: RecordEvidence[] = [];
    const seenRecordKeys = new Set<string>();
    const seenNonRecordTexts = new Set<string>();
    let budgetExceeded = false;
    let truncatedTexts = initial.data.truncatedTexts;

    const mergeSnapshot = (snap: Snapshot) => {
      const textMap = new Map(snap.texts.map(t => [t.id, t]));
      const recordTextIds = new Set((snap.records ?? []).flatMap(r => r.textIds));

      for (const text of snap.texts) {
        if (recordTextIds.has(text.id)) continue;
        const key = nonRecordTextKey(text);
        if (seenNonRecordTexts.has(key)) continue;
        if (mergedTexts.length >= limits.maxTexts) {
          truncatedTexts = true;
          budgetExceeded = true;
          return;
        }
        seenNonRecordTexts.add(key);
        mergedTexts.push({ ...text, id: `vt_${mergedTexts.length}` });
      }

      const idRemap = new Map<string, string>();
      for (const record of snap.records ?? []) {
        const key = recordDedupKey(record, textMap);
        if (seenRecordKeys.has(key)) continue;
        if (mergedRecords.length >= limits.maxCandidates) {
          budgetExceeded = true;
          return;
        }
        const rowTexts = record.textIds
          .map(id => textMap.get(id))
          .filter((entry): entry is TextEvidence => !!entry);
        if (mergedTexts.length + rowTexts.length > limits.maxTexts) {
          truncatedTexts = true;
          budgetExceeded = true;
          return;
        }
        const newTextIds: string[] = [];
        for (const text of rowTexts) {
          const newId = `vt_${mergedTexts.length}`;
          mergedTexts.push({ ...text, id: newId });
          newTextIds.push(newId);
        }
        const newRecordId = `vrecord_${mergedRecords.length}`;
        idRemap.set(record.id, newRecordId);
        const mappedParent = record.parentId ? idRemap.get(record.parentId) : undefined;
        mergedRecords.push({
          ...record,
          id: newRecordId,
          textIds: newTextIds,
          ...(mappedParent !== undefined ? { parentId: mappedParent } : {}),
        });
        seenRecordKeys.add(key);
      }
    };

    const anyScrolledDown = containers.some(c => c.initialScrollTop > 0);
    if (!anyScrolledDown) mergeSnapshot(initial.data);

    let allCompleted = true;
    for (const container of containers) {
      if (budgetExceeded) {
        allCompleted = false;
        break;
      }
      operation.signal.throwIfAborted();
      if (performance.now() >= operation.deadline) {
        allCompleted = false;
        break;
      }

      let steps = 0;
      let containerDone = false;

      if (container.initialScrollTop > 0) {
        await container.handle.evaluate(el => { el.scrollTop = 0; });
        await waitAnimationFrame(container.frame);
        steps++;
        operation.signal.throwIfAborted();
        const topCapture = await capture(page, {
          ...captureOptions,
          requireScope: false,
          signal: operation.signal,
          deadline: operation.deadline,
        });
        try {
          if (topCapture.data.truncatedTexts) truncatedTexts = true;
          mergeSnapshot(topCapture.data);
        } finally {
          await topCapture.dispose();
        }
      }

      while (steps < maxScrollSteps && !budgetExceeded) {
        operation.signal.throwIfAborted();
        if (performance.now() >= operation.deadline) break;

        const metrics = await container.handle.evaluate(el => ({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }));
        const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
        if (metrics.scrollTop >= maxScrollTop - 1) {
          containerDone = true;
          break;
        }

        const stepPx = Math.max(1, Math.floor(metrics.clientHeight * 0.8));
        const nextTop = Math.min(metrics.scrollTop + stepPx, maxScrollTop);
        await container.handle.evaluate((el, y) => { el.scrollTop = y; }, nextTop);
        await waitAnimationFrame(container.frame);
        steps++;
        operation.signal.throwIfAborted();

        const after = await container.handle.evaluate(el => ({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }));

        const stepCapture = await capture(page, {
          ...captureOptions,
          requireScope: false,
          signal: operation.signal,
          deadline: operation.deadline,
        });
        try {
          if (stepCapture.data.truncatedTexts) truncatedTexts = true;
          mergeSnapshot(stepCapture.data);
        } finally {
          await stepCapture.dispose();
        }

        const afterMax = Math.max(0, after.scrollHeight - after.clientHeight);
        if (after.scrollTop >= afterMax - 1) {
          containerDone = true;
          break;
        }
        if (after.scrollTop <= metrics.scrollTop) {
          containerDone = true;
          break;
        }
      }

      if (!containerDone) allCompleted = false;
    }

    const meetsDeclared = declaredTotal === undefined || mergedRecords.length >= declaredTotal;
    const recordInventoryComplete = allCompleted && !budgetExceeded && !truncatedTexts && meetsDeclared;
    return {
      ...initial.data,
      texts: mergedTexts,
      records: mergedRecords,
      recordInventoryComplete,
      truncatedTexts,
      truncated: initial.data.truncatedElements || truncatedTexts,
    };
  } finally {
    for (const container of containers) {
      await container.handle
        .evaluate((el, y) => { el.scrollTop = y; }, container.initialScrollTop)
        .catch(() => undefined);
    }
    await Promise.allSettled(owned.map(handle => handle.dispose()));
  }
}
