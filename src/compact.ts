import type { ElementInfo, FindElementsResult, Snapshot } from './types.js';
import type { SnapshotDiff } from './snapshot-diff.js';

const CONTROL_OR_LINE_BREAK_RE = /[\p{Cc}\u2028\u2029]+/gu;
const WHITESPACE_RE = /\s+/g;

/** Collapses newlines, control characters, and runs of whitespace into single spaces so values stay on one line. */
function sanitizeSingleLine(value: string): string {
  return value.replace(CONTROL_OR_LINE_BREAK_RE, ' ').replace(WHITESPACE_RE, ' ').trim();
}

/** Sanitizes inline tokens and `[...]` flag values so page content cannot break out of a line or forge flags. */
function sanitizeFlagValue(value: string): string {
  return sanitizeSingleLine(value)
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D')
    .replace(/,/g, '%2C');
}

function formatQuotedLabel(name: string, maxLen: number): string {
  return JSON.stringify(name.slice(0, maxLen)).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function formatElementLine(el: ElementInfo): string {
  const flags: string[] = [];
  if (el.required) flags.push('required');
  if (el.disabled) flags.push('disabled');
  if (el.readOnly) flags.push('readonly');
  if (el.filled) flags.push('filled');
  if (el.checked === true) flags.push('checked');
  else if (el.checked === 'mixed') flags.push('mixed');
  if (el.expanded === true) flags.push('expanded');
  if (el.multiple) flags.push('multiple');
  if (el.inputType && el.inputType !== 'text' && el.tag === 'input') flags.push(`type=${sanitizeFlagValue(el.inputType)}`);
  if (el.fieldName) flags.push(`name=${sanitizeFlagValue(el.fieldName)}`);
  if (el.frame > 0) flags.push(`frame=${el.frame}`);
  const label = el.name ? ` ${formatQuotedLabel(el.name, 120)}` : '';
  const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
  return `@${sanitizeFlagValue(el.id)} ${sanitizeFlagValue(el.role)}${label}${suffix}`;
}

/**
 * Formats a full Snapshot into a token-efficient line-oriented representation
 * (~60-75% smaller than raw JSON while preserving live refs and key control states).
 */
export function formatCompactSnapshot(snapshot: Snapshot): {
  url: string;
  title: string;
  truncated: boolean;
  elementCount: number;
  textCount: number;
  compact: string;
} {
  const lines: string[] = [];
  lines.push(`# ${sanitizeSingleLine(snapshot.title) || '(untitled)'} (${sanitizeSingleLine(snapshot.url)})`);
  if (snapshot.elements.length) {
    lines.push('## Controls');
    for (const el of snapshot.elements) lines.push(formatElementLine(el));
  }
  if (snapshot.texts.length) {
    const visibleTexts = snapshot.texts
      .filter(t => !t.attribute && t.text.trim())
      .slice(0, 60);
    if (visibleTexts.length) {
      lines.push('## Text');
      for (const t of visibleTexts) {
        const clean = sanitizeSingleLine(t.text).slice(0, 160);
        lines.push(`${sanitizeFlagValue(t.role)}: ${clean}`);
      }
    }
  }
  return {
    url: snapshot.url,
    title: snapshot.title,
    truncated: snapshot.truncated,
    elementCount: snapshot.elements.length,
    textCount: snapshot.texts.length,
    compact: lines.join('\n'),
  };
}

/** Formats a SnapshotDiff into a compact delta summary. */
export function formatCompactDiff(diff: SnapshotDiff): {
  url: string;
  urlChanged: boolean;
  titleChanged: boolean;
  summary: SnapshotDiff['summary'];
  compact: string;
} {
  const lines: string[] = [];
  if (diff.urlChanged) lines.push(`URL: ${diff.fromUrl ? sanitizeSingleLine(diff.fromUrl) : '(none)'} -> ${sanitizeSingleLine(diff.toUrl)}`);
  if (diff.titleChanged) lines.push(`Title: ${sanitizeSingleLine(diff.toTitle)}`);
  for (const el of diff.addedElements) lines.push(`+ ${formatElementLine(el)}`);
  for (const ch of diff.changedElements) {
    const label = ch.after.name ? ` ${formatQuotedLabel(ch.after.name, 100)}` : '';
    const state: string[] = [];
    if (ch.after.disabled !== ch.before.disabled) state.push(`disabled=${ch.after.disabled}`);
    if (ch.after.filled !== ch.before.filled) state.push(`filled=${Boolean(ch.after.filled)}`);
    if (ch.after.checked !== ch.before.checked) state.push(`checked=${String(ch.after.checked)}`);
    if (ch.after.expanded !== ch.before.expanded) state.push(`expanded=${String(ch.after.expanded)}`);
    lines.push(`~ @${sanitizeFlagValue(ch.after.id)} ${sanitizeFlagValue(ch.after.role)}${label} [${state.join(', ')}]`);
  }
  for (const rm of diff.removedElements) {
    const label = rm.name ? ` ${formatQuotedLabel(rm.name, 100)}` : '';
    lines.push(`- ${sanitizeFlagValue(rm.role)}${label}`);
  }
  for (const txt of diff.addedTexts.slice(0, 30)) lines.push(`+text: ${sanitizeSingleLine(txt.text).slice(0, 140)}`);
  for (const txt of diff.removedTexts.slice(0, 20)) lines.push(`-text: ${sanitizeSingleLine(txt.text).slice(0, 140)}`);
  if (!lines.length) lines.push('(no changes)');
  return {
    url: diff.toUrl,
    urlChanged: diff.urlChanged,
    titleChanged: diff.titleChanged,
    summary: diff.summary,
    compact: lines.join('\n'),
  };
}

/** Formats find_elements results into a compact ref list. */
export function formatCompactFindResults(result: FindElementsResult): {
  url: string;
  title: string;
  total: number;
  compact: string;
} {
  const lines = result.elements.map(formatElementLine);
  return {
    url: result.url,
    title: result.title,
    total: result.total,
    compact: lines.length ? lines.join('\n') : '(no matching elements)',
  };
}

/** Summarizes an intermediate snapshot, snapshot_diff, or find_elements step payload in batch_execute. */
export function summarizeBatchStepResult(
  command: 'snapshot' | 'snapshot_diff' | 'find_elements',
  result: Record<string, unknown>,
): Record<string, unknown> {
  const url = typeof result.url === 'string'
    ? result.url
    : typeof result.toUrl === 'string'
      ? result.toUrl
      : undefined;
  const observationId = typeof result.id === 'string'
    ? result.id
    : typeof result.observationId === 'string'
      ? result.observationId
      : undefined;
  const summary = result.summary && typeof result.summary === 'object'
    ? (result.summary as Record<string, unknown>)
    : undefined;
  const elementCount = typeof result.elementCount === 'number'
    ? result.elementCount
    : Array.isArray(result.elements)
      ? result.elements.length
      : typeof result.total === 'number'
        ? result.total
        : summary && typeof summary.addedElements === 'number' && typeof summary.changedElements === 'number'
          ? summary.addedElements + summary.changedElements
          : 0;
  const textCount = typeof result.textCount === 'number'
    ? result.textCount
    : Array.isArray(result.texts)
      ? result.texts.length
      : summary && typeof summary.addedTexts === 'number'
        ? summary.addedTexts
        : 0;
  return {
    ...(url !== undefined ? { url } : {}),
    ...(observationId !== undefined ? { observationId } : {}),
    elementCount,
    textCount,
    ...(command === 'snapshot_diff' && summary ? { summary } : {}),
    omitted: true,
  };
}
