import type { ElementInfo, FindElementsResult, Snapshot } from './types.js';
import { computeElementStateDeltas, type ElementOptionInfo, type ElementStateDelta, type SnapshotDiff } from './snapshot-diff.js';

const CONTROL_OR_LINE_BREAK_RE = /[\p{Cc}\u2028\u2029]+/gu;
const WHITESPACE_RE = /\s+/g;
const MAX_SNAPSHOT_TEXTS = 60;
const MAX_DIFF_ADDED_TEXTS = 30;
const MAX_DIFF_REMOVED_TEXTS = 20;
const MAX_COMPACT_OPTIONS = 5;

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

function optionDisplay(option: ElementOptionInfo, maxLen: number): string {
  return sanitizeFlagValue(option.label || option.value || `#${option.index}`).slice(0, maxLen);
}

function formatOptionList(options: readonly ElementOptionInfo[], maxItems: number, maxLabelLen: number): string {
  const shown = options.slice(0, maxItems).map(o => {
    const label = optionDisplay(o, maxLabelLen);
    return o.disabled ? `${label}(disabled)` : label;
  });
  const omitted = options.length - shown.length;
  return omitted > 0 ? `${shown.join('|')}|+${omitted} more` : shown.join('|');
}

function formatSelectedList(options: readonly ElementOptionInfo[]): string {
  if (!options.length) return 'none';
  const shown = options.slice(0, 3).map(o => optionDisplay(o, 32));
  const omitted = options.length - shown.length;
  return omitted > 0 ? `${shown.join('|')}|+${omitted}` : shown.join('|');
}

function roleNameKey(item: { role: string; name: string }): string {
  return `${sanitizeFlagValue(item.role)}\0${sanitizeSingleLine(item.name)}`;
}

function findDuplicateRoleNames(items: ReadonlyArray<{ role: string; name: string }>): Set<string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = roleNameKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) duplicates.add(key);
  }
  return duplicates;
}

function appendDisambiguationFlags(
  flags: string[],
  item: { name: string; context?: string; formName?: string },
): void {
  const formName = item.formName ? sanitizeFlagValue(item.formName).slice(0, 48) : '';
  const context = item.context ? sanitizeFlagValue(item.context).slice(0, 60) : '';
  const cleanName = sanitizeFlagValue(item.name);
  if (formName) flags.push(`form=${formName}`);
  if (context && context !== cleanName) flags.push(`context=${context}`);
}

function formatElementLine(el: ElementInfo, disambiguate = false): string {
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
  if (el.options?.length) {
    const selected = el.options.filter(o => o.selected);
    if (selected.length) flags.push(`selected=${formatSelectedList(selected)}`);
    flags.push(`options=${formatOptionList(el.options, MAX_COMPACT_OPTIONS, 24)}`);
  }
  if (disambiguate) appendDisambiguationFlags(flags, el);
  if (el.frame > 0) flags.push(`frame=${el.frame}`);
  const label = el.name ? ` ${formatQuotedLabel(el.name, 120)}` : '';
  const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
  return `@${sanitizeFlagValue(el.id)} ${sanitizeFlagValue(el.role)}${label}${suffix}`;
}

function formatStateDelta(delta: ElementStateDelta): string[] {
  switch (delta.field) {
    case 'disabled':
      return [`disabled=${delta.after}`];
    case 'readOnly':
      return [`readOnly=${delta.after}`];
    case 'filled':
      return [`filled=${delta.after}`];
    case 'checked':
      return [`checked=${String(delta.after)}`];
    case 'expanded':
      return [`expanded=${String(delta.after)}`];
    case 'options': {
      const tokens: string[] = [];
      if (delta.selectionChanged) {
        tokens.push(`selected=${formatSelectedList(delta.beforeSelected)}->${formatSelectedList(delta.afterSelected)}`);
      }
      if (delta.addedOptions.length) {
        tokens.push(`options+=${formatOptionList(delta.addedOptions, 3, 24)}`);
      }
      if (delta.removedOptions.length) {
        tokens.push(`options-=${formatOptionList(delta.removedOptions, 3, 24)}`);
      }
      if (delta.disabledChanged.length) {
        const shown = delta.disabledChanged
          .slice(0, 3)
          .map(d => `${optionDisplay(d.option, 24)}:${d.disabled}`);
        const omitted = delta.disabledChanged.length - shown.length;
        tokens.push(`optionDisabled=${shown.join('|')}${omitted > 0 ? `|+${omitted} more` : ''}`);
      }
      if (delta.orderOrMetaChanged || !tokens.length) {
        tokens.push(`options=changed(${delta.afterCount})`);
      }
      return tokens;
    }
    default: {
      const exhaustive: never = delta;
      return exhaustive;
    }
  }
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
    const duplicates = findDuplicateRoleNames(snapshot.elements);
    lines.push('## Controls');
    for (const el of snapshot.elements) {
      lines.push(formatElementLine(el, duplicates.has(roleNameKey(el))));
    }
  }
  let omittedTexts = 0;
  if (snapshot.texts.length) {
    const allVisibleTexts = snapshot.texts.filter(t => !t.attribute && t.text.trim());
    const visibleTexts = allVisibleTexts.slice(0, MAX_SNAPSHOT_TEXTS);
    omittedTexts = allVisibleTexts.length - visibleTexts.length;
    if (visibleTexts.length) {
      lines.push('## Text');
      for (const t of visibleTexts) {
        const clean = sanitizeSingleLine(t.text).slice(0, 160);
        lines.push(`${sanitizeFlagValue(t.role)}: ${clean}`);
      }
      if (omittedTexts > 0) {
        lines.push(`... (+${omittedTexts} more text items)`);
      }
    }
  }
  return {
    url: snapshot.url,
    title: snapshot.title,
    truncated: snapshot.truncated || omittedTexts > 0,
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
  truncated: boolean;
  summary: SnapshotDiff['summary'];
  compact: string;
} {
  const lines: string[] = [];
  if (diff.urlChanged) lines.push(`URL: ${diff.fromUrl ? sanitizeSingleLine(diff.fromUrl) : '(none)'} -> ${sanitizeSingleLine(diff.toUrl)}`);
  if (diff.titleChanged) lines.push(`Title: ${sanitizeSingleLine(diff.toTitle)}`);
  const duplicates = findDuplicateRoleNames([
    ...diff.addedElements,
    ...diff.changedElements.map(ch => ch.after),
    ...diff.removedElements,
  ]);
  for (const el of diff.addedElements) {
    lines.push(`+ ${formatElementLine(el, duplicates.has(roleNameKey(el)))}`);
  }
  for (const ch of diff.changedElements) {
    const label = ch.after.name ? ` ${formatQuotedLabel(ch.after.name, 100)}` : '';
    const state = computeElementStateDeltas(ch.before, ch.after).flatMap(formatStateDelta);
    if (!state.length) state.push('changed');
    if (duplicates.has(roleNameKey(ch.after))) appendDisambiguationFlags(state, ch.after);
    lines.push(`~ @${sanitizeFlagValue(ch.after.id)} ${sanitizeFlagValue(ch.after.role)}${label} [${state.join(', ')}]`);
  }
  for (const rm of diff.removedElements) {
    const label = rm.name ? ` ${formatQuotedLabel(rm.name, 100)}` : '';
    const flags: string[] = [];
    if (duplicates.has(roleNameKey(rm))) appendDisambiguationFlags(flags, rm);
    const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
    lines.push(`- ${sanitizeFlagValue(rm.role)}${label}${suffix}`);
  }
  const omittedAddedTexts = Math.max(0, diff.addedTexts.length - MAX_DIFF_ADDED_TEXTS);
  for (const txt of diff.addedTexts.slice(0, MAX_DIFF_ADDED_TEXTS)) {
    lines.push(`+text: ${sanitizeSingleLine(txt.text).slice(0, 140)}`);
  }
  if (omittedAddedTexts > 0) {
    lines.push(`... (+${omittedAddedTexts} more added text items)`);
  }
  const omittedRemovedTexts = Math.max(0, diff.removedTexts.length - MAX_DIFF_REMOVED_TEXTS);
  for (const txt of diff.removedTexts.slice(0, MAX_DIFF_REMOVED_TEXTS)) {
    lines.push(`-text: ${sanitizeSingleLine(txt.text).slice(0, 140)}`);
  }
  if (omittedRemovedTexts > 0) {
    lines.push(`... (+${omittedRemovedTexts} more removed text items)`);
  }
  if (!lines.length) lines.push('(no changes)');
  return {
    url: diff.toUrl,
    urlChanged: diff.urlChanged,
    titleChanged: diff.titleChanged,
    truncated: omittedAddedTexts > 0 || omittedRemovedTexts > 0,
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
  const duplicates = findDuplicateRoleNames(result.elements);
  const lines = result.elements.map(el => formatElementLine(el, duplicates.has(roleNameKey(el))));
  return {
    url: result.url,
    title: result.title,
    total: result.total,
    compact: lines.length ? lines.join('\n') : '(no matching elements)',
  };
}
