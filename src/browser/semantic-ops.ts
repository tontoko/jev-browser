import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Page } from 'playwright-core';
import type { DecisionEngine } from '../decision.js';
import { BrowserError } from '../errors.js';
import {
  assertScope,
  capture,
  currentSemanticEvidence,
  readLocatorEvidence,
  semanticWithinScope,
  verifyTarget,
  type Captured,
  type Scope,
} from '../observation.js';
import { compareSemanticWork, elementEvidence, locateSemanticTargets, semanticThreshold } from '../semantic.js';
import type {
  OperationOptions,
  SemanticActual,
  SemanticCompareOptions,
  SemanticComparisonRequest,
  SemanticComparisonResult,
  SemanticEvidence,
  SemanticLocateOptions,
  SemanticTarget,
} from '../types.js';
import { observationOptions, remainingTime, type Operation, type View } from './shared.js';

export interface SemanticOpsHost {
  page: () => Page;
  view: (options: OperationOptions) => View;
  engine: () => DecisionEngine;
  snapshotCapture: () => Captured | undefined;
  setSnapshotCapture: (captured: Captured) => void;
  invalidate: () => Promise<void>;
  exclusive: <T>(options: OperationOptions, fn: (operation: Operation) => Promise<T>, command?: string) => Promise<T>;
  scoped: <T>(scope: string | undefined, operation: Operation, fn: (scope: Scope | undefined) => Promise<T>) => Promise<T>;
}

export async function locateSemanticBatchOp(
  host: SemanticOpsHost,
  descriptions: string[],
  options: SemanticLocateOptions,
): Promise<SemanticTarget[]> {
  const threshold = semanticThreshold(options.minConfidence);
  if (!Array.isArray(descriptions) || !descriptions.length || descriptions.some(description => typeof description !== 'string' || !description.trim())) {
    throw new BrowserError('INVALID_ARGUMENT', 'Nonempty semantic target descriptions are required.');
  }
  const tasks = [...descriptions];
  const view = host.view(options);
  return host.exclusive(options, operation =>
    host.scoped(options.scope, operation, async scope => {
      await host.invalidate();
      operation.signal.throwIfAborted();
      const observed = await capture(host.page(), {
        ...observationOptions(view),
        scope,
        requireScope: true,
        signal: operation.signal,
        deadline: operation.deadline,
      });
      let retained = false;
      try {
        const { targets } = await locateSemanticTargets(observed.data, tasks, host.engine(), operation.signal, threshold);
        await Promise.all(
          targets.map(async target => {
            const ref = observed.refs.get(target.ref)!;
            await verifyTarget(ref, operation.signal);
            if (!(await semanticWithinScope(ref, scope))) {
              throw new BrowserError('SEMANTIC_NO_MATCH', 'The discovered semantic target left the caller scope during inference.');
            }
          }),
        );
        operation.signal.throwIfAborted();
        host.setSnapshotCapture(observed);
        retained = true;
        return targets;
      } finally {
        if (!retained) await observed.dispose();
      }
    }),
  );
}

async function resolveSemanticActual(
  host: SemanticOpsHost,
  actual: SemanticActual,
  operation: Operation,
  scope?: Scope,
): Promise<{
  description?: string;
  evidence?: SemanticEvidence;
  sourceSemantic?: boolean;
  sourceConfidence?: number;
  sourceModel?: string;
  sourceModels?: string[];
  readCurrent?: () => Promise<SemanticEvidence | undefined>;
}> {
  if ('locator' in actual) {
    const locator = actual.locator;
    const property = actual.property ?? 'text';
    const attribute = actual.attribute;
    const sourceId = `locator_${randomUUID()}`;
    const observed = await readLocatorEvidence(host.page(), locator, property, attribute, sourceId, {
      scope,
      signal: operation.signal,
      timeoutMs: remainingTime(operation),
    });
    return {
      evidence: observed.evidence,
      sourceSemantic: false,
      sourceConfidence: 1,
      readCurrent: async () => {
        if (
          host.page().url() !== observed.rawURL ||
          observed.frame.isDetached() ||
          !host.page().frames().includes(observed.frame) ||
          observed.frame.url() !== observed.frameURL
        ) {
          return;
        }
        try {
          const current = await readLocatorEvidence(host.page(), locator, property, attribute, sourceId, {
            scope,
            signal: operation.signal,
            timeoutMs: remainingTime(operation),
            current: true,
          });
          return current.frame === observed.frame && current.frameURL === observed.frameURL && current.rawURL === observed.rawURL
            ? current.evidence
            : undefined;
        } catch {
          operation.signal.throwIfAborted();
          return;
        }
      },
    };
  }
  if ('description' in actual) {
    if (!actual.description.trim()) throw new BrowserError('INVALID_ARGUMENT', 'A semantic actual description is required.');
    return { description: actual.description };
  }
  const id = actual.ref.startsWith('ref:') ? actual.ref.slice(4) : actual.ref;
  const captured = host.snapshotCapture();
  if (!captured || host.page().url() !== captured.rawURL || ('snapshotId' in actual && actual.snapshotId !== captured.data.id)) {
    throw new BrowserError('STALE_TARGET', 'The semantic target ref is expired or belongs to another observation.');
  }
  const ref = captured.refs.get(id);
  if (!ref) throw new BrowserError('STALE_TARGET', 'The semantic target ref is not present in the current observation.');
  await verifyTarget(ref, operation.signal);
  if (!(await semanticWithinScope(ref, scope))) {
    throw new BrowserError('SEMANTIC_NO_MATCH', 'The captured semantic ref is outside the explicit caller scope.');
  }
  const semantic = 'snapshotId' in actual;
  const confidence = semantic ? actual.confidence : 1;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new BrowserError('INVALID_ARGUMENT', 'Semantic target confidence must be between 0 and 1.');
  }
  return {
    evidence: elementEvidence(ref.info),
    sourceSemantic: semantic,
    sourceConfidence: confidence,
    ...(semantic ? { sourceModel: actual.model, sourceModels: actual.models } : {}),
  };
}

function semanticEvidenceUnchanged(current: SemanticEvidence, original: SemanticEvidence): boolean {
  const { frame: _currentFrame, ...currentContent } = current;
  const { frame: _originalFrame, ...originalContent } = original;
  return isDeepStrictEqual(currentContent, originalContent);
}

function assertSemanticResults(results: SemanticComparisonResult[], expected: string[]): SemanticComparisonResult[] {
  const index = results.findIndex(result => result.status !== 'passed');
  if (index < 0) return results;
  const result = results[index]!;
  const code = result.status === 'failed' ? 'SEMANTIC_ASSERTION_FAILED' : 'SEMANTIC_ASSERTION_INCONCLUSIVE';
  const reason =
    result.freshness === 'changed'
      ? 'the evidence changed during verification'
      : `comparison ${result.confidence.toFixed(3)}/${result.threshold.toFixed(3)}, source ${result.sourceConfidence.toFixed(3)}/${result.sourceThreshold.toFixed(3)}`;
  const error = new BrowserError(code, `Semantic assertion ${index} ${result.status}: ${reason}.`);
  error.semantic = { results, expected };
  throw error;
}

export async function compareSemanticBatchOp(
  host: SemanticOpsHost,
  rawRequests: SemanticComparisonRequest[],
  rawOptions: SemanticCompareOptions,
  live: boolean,
): Promise<SemanticComparisonResult[]> {
  if (!Array.isArray(rawRequests) || (live && !rawRequests.length)) {
    throw new BrowserError('INVALID_ARGUMENT', 'Semantic assertions require a nonempty request array.');
  }
  const requests = rawRequests.map(request => {
    if (!request || typeof request !== 'object' || !request.actual || typeof request.actual !== 'object') {
      throw new BrowserError('INVALID_ARGUMENT', 'A semantic request needs an actual source and expected meaning.');
    }
    const actual = request.actual;
    if (['description', 'ref', 'locator'].filter(key => key in actual).length !== 1) {
      throw new BrowserError('INVALID_ARGUMENT', 'Choose exactly one semantic description, captured ref, or caller Locator.');
    }
    if (
      ('description' in actual && (typeof actual.description !== 'string' || !actual.description.trim())) ||
      ('ref' in actual && (typeof actual.ref !== 'string' || !actual.ref.trim()))
    ) {
      throw new BrowserError('INVALID_ARGUMENT', 'Semantic descriptions and refs must be nonempty strings.');
    }
    return {
      ...request,
      actual: { ...actual, ...('models' in actual && actual.models ? { models: [...actual.models] } : {}) },
    };
  });
  const options = { ...rawOptions };
  const thresholds = requests.map(request => semanticThreshold(request.minConfidence ?? options.minConfidence));
  const sourceThresholds = requests.map((request, index) =>
    semanticThreshold(request.minSourceConfidence ?? options.minSourceConfidence, 'minSourceConfidence', thresholds[index]!),
  );
  for (const request of requests) {
    if (typeof request.expected !== 'string' || !request.expected.trim()) {
      throw new BrowserError('INVALID_ARGUMENT', 'Semantic expected meaning must be a nonempty string.');
    }
  }
  if (!requests.length) return [];
  const view = host.view(options);
  return host.exclusive(options, operation =>
    host.scoped(options.scope, operation, async scope => {
      await assertScope(host.page(), scope);
      const observationStarted = performance.now();
      const work = [];
      const currentReaders: Array<(() => Promise<SemanticEvidence | undefined>) | undefined> = [];
      for (const [index, request] of requests.entries()) {
        const { readCurrent, ...actual } = await resolveSemanticActual(host, request.actual, operation, scope);
        currentReaders[index] = readCurrent;
        work.push({
          ...actual,
          expected: request.expected,
          threshold: thresholds[index]!,
          sourceThreshold: sourceThresholds[index]!,
        });
      }
      const needsObservation = work.some(item => !item.evidence);
      const observed = needsObservation
        ? await capture(host.page(), {
            ...observationOptions(view),
            scope,
            semanticRefs: live,
            signal: operation.signal,
            deadline: operation.deadline,
          })
        : undefined;
      const observationMs = performance.now() - observationStarted;
      try {
        operation.signal.throwIfAborted();
        const results = await compareSemanticWork(
          observed?.data,
          work,
          { decide: (request, decideOptions) => host.engine().decide(request, decideOptions) },
          operation.signal,
          view.maxCandidates,
        );
        for (const result of results) {
          result.usage.observationMs += observationMs;
          result.freshness = 'snapshot';
        }
        if (live) {
          const started = performance.now();
          await Promise.all(
            results.map(async (result, index) => {
              const source =
                observed?.textRefs?.has(result.evidence.sourceId) || observed?.refs.has(result.evidence.sourceId)
                  ? observed
                  : host.snapshotCapture();
              const current = currentReaders[index]
                ? await currentReaders[index]!()
                : source
                  ? await currentSemanticEvidence(host.page(), source, result.evidence, scope)
                  : undefined;
              result.freshness = current && semanticEvidenceUnchanged(current, result.evidence) ? 'verified' : 'changed';
              if (result.freshness === 'changed') {
                result.status = 'inconclusive';
                if (current) result.currentEvidence = current;
              }
            }),
          );
          operation.signal.throwIfAborted();
          for (const result of results) result.usage.verificationMs += performance.now() - started;
        }
        if (live) return assertSemanticResults(results, requests.map(request => request.expected));
        return results;
      } finally {
        await observed?.dispose();
      }
    }),
  );
}
