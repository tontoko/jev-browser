import type { Frame } from 'playwright-core';
import { normalizeTextForCache, normalizeURLForCache, type CacheNormalizeOptions } from './cache-key.js';
import { redactString } from './redact.js';

/** Stable, normalized identity for an observed browser frame (main or subframe). */
export interface FrameDescriptor {
  isMain: boolean;
  name: string;
  url: string;
  srcdoc: boolean;
  title: string;
  path: string[];
}

function safeFrameUrl(frame: Frame): string {
  try {
    return frame.url();
  } catch {
    return '';
  }
}

function safeFrameName(frame: Frame): string {
  try {
    return frame.name();
  } catch {
    return '';
  }
}

function isSrcdocUrl(rawUrl: string): boolean {
  return rawUrl === 'about:srcdoc' || rawUrl.startsWith('about:srcdoc');
}

function isMeaningfulUrl(desc: FrameDescriptor): boolean {
  return Boolean(desc.url) && !desc.srcdoc && desc.url !== 'about:blank' && desc.url !== 'about:srcdoc';
}

function pathsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((seg, idx) => seg === b[idx]);
}

const NORMALIZED_PLACEHOLDER_RE = /%3C(uuid|ulid|jwt|token|timestamp|date|port)%3E/gi;

function normalizeFrameUrl(rawUrl: string, normalizeOptions?: CacheNormalizeOptions): string {
  return normalizeURLForCache(rawUrl, normalizeOptions).replace(NORMALIZED_PLACEHOLDER_RE, '<$1>');
}

function normalizePathSegment(segment: string, normalizeOptions?: CacheNormalizeOptions): string {
  const trimmed = segment.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return normalizeFrameUrl(trimmed, normalizeOptions);
  return redactString(normalizeTextForCache(trimmed, normalizeOptions));
}

/**
 * Synchronously derives a normalized FrameDescriptor from a Playwright Frame and its already-observed title.
 * Performs zero CDP round-trips.
 */
export function buildFrameDescriptor(
  frame: Frame,
  title = '',
  normalizeOptions?: CacheNormalizeOptions,
): FrameDescriptor {
  const rawUrl = safeFrameUrl(frame);
  const url = normalizeFrameUrl(rawUrl, normalizeOptions);
  const srcdoc = isSrcdocUrl(rawUrl);
  const isMain = frame.parentFrame() === null;
  const name = redactString(normalizeTextForCache(safeFrameName(frame).trim(), normalizeOptions));
  const cleanTitle = redactString(normalizeTextForCache(title.trim(), normalizeOptions));
  const path: string[] = [];
  let cursor: Frame | null = frame;
  while (cursor && cursor.parentFrame() !== null) {
    const segName = redactString(normalizeTextForCache(safeFrameName(cursor).trim(), normalizeOptions));
    const segUrl = normalizeFrameUrl(safeFrameUrl(cursor), normalizeOptions);
    path.push(segName || segUrl);
    cursor = cursor.parentFrame();
  }
  path.reverse();
  return { isMain, name, url, srcdoc, title: cleanTitle, path };
}

/** Normalizes and redacts a FrameDescriptor for trajectory storage or comparison. */
export function normalizeFrameDescriptor(
  descriptor: FrameDescriptor,
  normalizeOptions?: CacheNormalizeOptions,
): FrameDescriptor {
  const url = normalizeFrameUrl(descriptor.url, normalizeOptions);
  const srcdoc = Boolean(descriptor.srcdoc || isSrcdocUrl(descriptor.url) || isSrcdocUrl(url));
  const name = redactString(normalizeTextForCache(descriptor.name.trim(), normalizeOptions));
  const title = redactString(normalizeTextForCache(descriptor.title.trim(), normalizeOptions));
  const path = descriptor.path.map(seg => normalizePathSegment(seg, normalizeOptions));
  return { isMain: Boolean(descriptor.isMain), name, url, srcdoc, title, path };
}

function uniqueIndex(matches: readonly { index: number }[]): number | undefined {
  return matches.length === 1 ? matches[0]!.index : undefined;
}

/**
 * Resolves a recorded FrameDescriptor to a unique capture frame index in the current Snapshot.
 * Enforces main-frame vs subframe separation and returns undefined when resolution is absent or ambiguous.
 */
export function resolveFrameIndex(
  frames: readonly (FrameDescriptor | undefined)[] | undefined,
  target: FrameDescriptor,
  normalizeOptions?: CacheNormalizeOptions,
): number | undefined {
  const normTarget = normalizeFrameDescriptor(target, normalizeOptions);
  if (!frames?.length) {
    return normTarget.isMain ? 0 : undefined;
  }
  const candidates: Array<{ index: number; desc: FrameDescriptor }> = [];
  for (const [index, desc] of frames.entries()) {
    if (!desc || Boolean(desc.isMain) !== normTarget.isMain) continue;
    candidates.push({ index, desc: normalizeFrameDescriptor(desc, normalizeOptions) });
  }
  if (!candidates.length) return undefined;
  if (normTarget.isMain) return uniqueIndex(candidates);

  if (normTarget.title) {
    const exactWithTitle = candidates.filter(
      c =>
        c.desc.name === normTarget.name &&
        c.desc.url === normTarget.url &&
        c.desc.srcdoc === normTarget.srcdoc &&
        pathsEqual(c.desc.path, normTarget.path) &&
        c.desc.title === normTarget.title,
    );
    if (exactWithTitle.length === 1) return exactWithTitle[0]!.index;
    if (exactWithTitle.length > 1) return undefined;
  }

  if (normTarget.name || isMeaningfulUrl(normTarget)) {
    const exact = candidates.filter(
      c =>
        c.desc.name === normTarget.name &&
        c.desc.url === normTarget.url &&
        c.desc.srcdoc === normTarget.srcdoc &&
        pathsEqual(c.desc.path, normTarget.path),
    );
    if (exact.length === 1) return exact[0]!.index;
    if (exact.length > 1) return undefined;
  }

  if (normTarget.name) {
    const byName = candidates.filter(c => c.desc.name === normTarget.name);
    if (byName.length === 1) return byName[0]!.index;
    if (byName.length > 1) {
      if (isMeaningfulUrl(normTarget)) {
        const narrowed = byName.filter(c => c.desc.url === normTarget.url && !c.desc.srcdoc);
        if (narrowed.length === 1) return narrowed[0]!.index;
      }
      if (normTarget.title) {
        const narrowed = byName.filter(c => c.desc.title === normTarget.title);
        if (narrowed.length === 1) return narrowed[0]!.index;
      }
      return undefined;
    }
  }

  if (isMeaningfulUrl(normTarget)) {
    const byUrl = candidates.filter(c => c.desc.url === normTarget.url && !c.desc.srcdoc);
    if (byUrl.length === 1) return byUrl[0]!.index;
    if (byUrl.length > 1) return undefined;
  }

  if (normTarget.title) {
    const byTitle = candidates.filter(c => c.desc.title === normTarget.title);
    if (byTitle.length === 1) return byTitle[0]!.index;
    if (byTitle.length > 1) return undefined;
  }

  return undefined;
}
