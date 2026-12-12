import type { ElementInfo, FindElementsResult, Snapshot } from './types.js';
import type { ElementOptionSummary, SnapshotDiff } from './snapshot-diff.js';

const CONTROL_OR_LINE_BREAK_RE = /[\p{Cc}\u2028\u2029]+/gu;
const WHITESPACE_RE = /\s+/g;
const MAX_COMPACT_OPTIONS = 8;
const MAX_COMPACT_OPTION_TEXT = 40;
const MAX_DIFF_OPTION_ITEMS = 4;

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

function sanitizeOptionToken(value: string): string {
  return sanitizeFlagValue(sanitizeSingleLine(value).slice(0, MAX_COMPACT_OPTION_TEXT));
}

function formatOptionPair(labelRaw: string, valueRaw: string): string {
  const label = sanitizeOptionToken(labelRaw);
  const value = sanitizeOptionToken(valueRaw);
  if (label && value && label !== value) return `${label}=${value}`;
  return label || value || '(empty)';
}

function formatCompactOptions(options: NonNullable<ElementInfo['options']>): string {
  const ordered = [...options.filter(o => o.selected), ...options.filter(o => !o.selected)];
  const shown = ordered.slice(0, MAX_COMPACT_OPTIONS).map(o => {
    const prefix = o.selected ? '*' : '';
    const suffix = o.disabled ? ' (disabled)' : '';
    return `${prefix}${formatOptionPair(o.label, o.value)}${suffix}`;
  });
  const omitted = ordered.length - shown.length;
  if (omitted > 0) shown.push(`+${omitted} more`);
  return shown.join(' | ');
}

function formatOptionSummaryList(items: { label: string; value: string }[]): string {
  if (!items.length) return '(none)';
  const shown = items.slice(0, MAX_DIFF_OPTION_ITEMS).map(o => formatOptionPair(o.label, o.value));
  const omitted = items.length - shown.length;
  if (omitted > 0) shown.push(`+${omitted} more`);
  return shown.join('|');
}

function formatOptionDiffFlags(before?: ElementOptionSummary, after?: ElementOptionSummary): string[] {
  if (!before && !after) return [];
  const flags: string[] = [];
  const beforeSelected = formatOptionSummaryList(before?.selected ?? []);
  const afterSelected = formatOptionSummaryList(after?.selected ?? []);
  if (beforeSelected !== afterSelected) flags.push(`selected=${beforeSelected}->${afterSelected}`);

  const beforeDisabled = formatOptionSummaryList(before?.disabled ?? []);
  const afterDisabled = formatOptionSummaryList(after?.disabled ?? []);
  if (beforeDisabled !== afterDisabled) flags.push(`disabledOptions=${beforeDisabled}->${afterDisabled}`);

  const beforeCount = before?.count ?? 0;
  const afterCount = after?.count ?? 0;
  if (beforeCount !== afterCount) flags.push(`options=${beforeCount}->${afterCount}`);

  if (!flags.length) flags.push('options=updated');
  return flags;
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
  if (el.options?.length) flags.push(`options=${formatCompactOptions(el.options)}`);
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
  truncatedElements: boolean;
  truncatedTexts: boolean;
  busy: boolean;
  scroll?: Snapshot['scroll'];
  elementCount: number;
  textCount: number;
  compact: string;
} {
  const lines: string[] = [];
  const headerState: string[] = [];
  if (snapshot.busy) headerState.push('busy');
  if (snapshot.scroll && (snapshot.scroll.y > 0 || snapshot.scroll.maxY > 0)) {
    const y = Number.isFinite(snapshot.scroll.y) ? Math.round(snapshot.scroll.y) : 0;
    const maxY = Number.isFinite(snapshot.scroll.maxY) ? Math.round(snapshot.scroll.maxY) : 0;
    headerState.push(`scroll=${y}/${maxY}`);
  }
  if (snapshot.truncatedElements) headerState.push('truncatedElements');
  if (snapshot.truncatedTexts) headerState.push('truncatedTexts');
  if (!snapshot.truncatedElements && !snapshot.truncatedTexts && snapshot.truncated) headerState.push('truncated');
  const headerSuffix = headerState.length ? ` [${headerState.join(', ')}]` : '';
  lines.push(`# ${sanitizeSingleLine(snapshot.title) || '(untitled)'} (${sanitizeSingleLine(snapshot.url)})${headerSuffix}`);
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
    truncated: Boolean(snapshot.truncated),
    truncatedElements: Boolean(snapshot.truncatedElements),
    truncatedTexts: Boolean(snapshot.truncatedTexts),
    busy: Boolean(snapshot.busy),
    ...(snapshot.scroll ? { scroll: snapshot.scroll } : {}),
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
    if (ch.after.readOnly !== ch.before.readOnly) state.push(`readonly=${ch.after.readOnly}`);
    if (ch.after.filled !== ch.before.filled) state.push(`filled=${Boolean(ch.after.filled)}`);
    if (ch.after.checked !== ch.before.checked) state.push(`checked=${String(ch.after.checked)}`);
    if (ch.after.expanded !== ch.before.expanded) state.push(`expanded=${String(ch.after.expanded)}`);
    if (ch.before.options || ch.after.options) state.push(...formatOptionDiffFlags(ch.before.options, ch.after.options));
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
  truncated: boolean;
  truncatedElements: boolean;
  compact: string;
} {
  const lines = result.elements.map(formatElementLine);
  if (!lines.length) lines.push('(no matching elements)');
  if (result.truncatedElements) {
    lines.push('# truncated: snapshot element limit reached before filtering; raise maxElements for complete results');
  }
  return {
    url: result.url,
    title: result.title,
    total: result.total,
    truncated: Boolean(result.truncated),
    truncatedElements: Boolean(result.truncatedElements),
    compact: lines.join('\n'),
  };
}
