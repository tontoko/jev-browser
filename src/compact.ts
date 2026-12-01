import type { ElementInfo, FindElementsResult, Snapshot } from './types.js';
import type { SnapshotDiff } from './snapshot-diff.js';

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
  if (el.inputType && el.inputType !== 'text' && el.tag === 'input') flags.push(`type=${el.inputType}`);
  if (el.fieldName) flags.push(`name=${el.fieldName}`);
  if (el.frame > 0) flags.push(`frame=${el.frame}`);
  const label = el.name ? ` ${JSON.stringify(el.name.slice(0, 120))}` : '';
  const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
  return `@${el.id} ${el.role}${label}${suffix}`;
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
  lines.push(`# ${snapshot.title || '(untitled)'} (${snapshot.url})`);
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
        const clean = t.text.replace(/\s+/g, ' ').trim().slice(0, 160);
        lines.push(`${t.role}: ${clean}`);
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
  if (diff.urlChanged) lines.push(`URL: ${diff.fromUrl ?? '(none)'} -> ${diff.toUrl}`);
  if (diff.titleChanged) lines.push(`Title: ${diff.toTitle}`);
  for (const el of diff.addedElements) lines.push(`+ ${formatElementLine(el)}`);
  for (const ch of diff.changedElements) {
    const label = ch.after.name ? ` ${JSON.stringify(ch.after.name.slice(0, 100))}` : '';
    const state: string[] = [];
    if (ch.after.disabled !== ch.before.disabled) state.push(`disabled=${ch.after.disabled}`);
    if (ch.after.filled !== ch.before.filled) state.push(`filled=${Boolean(ch.after.filled)}`);
    if (ch.after.checked !== ch.before.checked) state.push(`checked=${String(ch.after.checked)}`);
    if (ch.after.expanded !== ch.before.expanded) state.push(`expanded=${String(ch.after.expanded)}`);
    lines.push(`~ @${ch.after.id} ${ch.after.role}${label} [${state.join(', ')}]`);
  }
  for (const rm of diff.removedElements) {
    const label = rm.name ? ` ${JSON.stringify(rm.name.slice(0, 100))}` : '';
    lines.push(`- ${rm.role}${label}`);
  }
  for (const txt of diff.addedTexts.slice(0, 30)) lines.push(`+text: ${txt.text.replace(/\s+/g, ' ').trim().slice(0, 140)}`);
  for (const txt of diff.removedTexts.slice(0, 20)) lines.push(`-text: ${txt.text.replace(/\s+/g, ' ').trim().slice(0, 140)}`);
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
