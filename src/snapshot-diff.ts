import type { ElementInfo, Snapshot, TextEvidence } from './types.js';

export type ElementOptionInfo = NonNullable<ElementInfo['options']>[number];

export type ElementDiffState = Pick<ElementInfo, 'disabled' | 'readOnly' | 'filled' | 'checked' | 'expanded' | 'options'>;

export interface OptionDisabledDelta {
  option: ElementOptionInfo;
  disabled: boolean;
}

export type ElementStateDelta =
  | { field: 'disabled'; before: boolean; after: boolean }
  | { field: 'readOnly'; before: boolean; after: boolean }
  | { field: 'filled'; before: boolean; after: boolean }
  | { field: 'checked'; before: ElementInfo['checked']; after: ElementInfo['checked'] }
  | { field: 'expanded'; before: ElementInfo['expanded']; after: ElementInfo['expanded'] }
  | {
      field: 'options';
      beforeSelected: ElementOptionInfo[];
      afterSelected: ElementOptionInfo[];
      selectionChanged: boolean;
      addedOptions: ElementOptionInfo[];
      removedOptions: ElementOptionInfo[];
      disabledChanged: OptionDisabledDelta[];
      orderOrMetaChanged: boolean;
      afterCount: number;
    };

export interface ElementChange {
  key: string;
  before: ElementDiffState;
  after: Pick<ElementInfo, 'id' | 'role' | 'name' | 'disabled' | 'readOnly' | 'filled' | 'checked' | 'expanded' | 'options'> &
    Partial<Pick<ElementInfo, 'context' | 'formName'>>;
}

export interface SnapshotDiff {
  urlChanged: boolean;
  fromUrl?: string;
  toUrl: string;
  titleChanged: boolean;
  toTitle: string;
  addedElements: ElementInfo[];
  removedElements: (Pick<ElementInfo, 'frame' | 'role' | 'name' | 'tag' | 'fieldName'> &
    Partial<Pick<ElementInfo, 'context' | 'formName'>>)[];
  changedElements: ElementChange[];
  addedTexts: TextEvidence[];
  removedTexts: Pick<TextEvidence, 'frame' | 'role' | 'text'>[];
  summary: {
    addedElements: number;
    removedElements: number;
    changedElements: number;
    addedTexts: number;
    removedTexts: number;
  };
}

function optionsEqual(left: readonly ElementOptionInfo[], right: readonly ElementOptionInfo[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.index !== b.index || a.label !== b.label || a.value !== b.value || a.selected !== b.selected || a.disabled !== b.disabled) {
      return false;
    }
  }
  return true;
}

function selectedOptionsEqual(left: readonly ElementOptionInfo[], right: readonly ElementOptionInfo[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.index !== b.index || a.value !== b.value || a.label !== b.label) return false;
  }
  return true;
}

function indexOptions(options: readonly ElementOptionInfo[]): Map<string, ElementOptionInfo> {
  const counts = new Map<string, number>();
  const map = new Map<string, ElementOptionInfo>();
  for (const option of options) {
    const base = `${option.value}\0${option.label}`;
    const ord = counts.get(base) ?? 0;
    counts.set(base, ord + 1);
    map.set(`${base}\0#${ord}`, option);
  }
  return map;
}

/**
 * Single source of truth for element state deltas shared by `diffSnapshots` and `formatCompactDiff`.
 * Every variant returned here must be rendered by `formatCompactDiff` so no detected change can drop into `[]`.
 */
export function computeElementStateDeltas(before: ElementDiffState, after: ElementDiffState): ElementStateDelta[] {
  const deltas: ElementStateDelta[] = [];
  if (before.disabled !== after.disabled) {
    deltas.push({ field: 'disabled', before: before.disabled, after: after.disabled });
  }
  if (before.readOnly !== after.readOnly) {
    deltas.push({ field: 'readOnly', before: before.readOnly, after: after.readOnly });
  }
  if (Boolean(before.filled) !== Boolean(after.filled)) {
    deltas.push({ field: 'filled', before: Boolean(before.filled), after: Boolean(after.filled) });
  }
  if (before.checked !== after.checked) {
    deltas.push({ field: 'checked', before: before.checked, after: after.checked });
  }
  if (before.expanded !== after.expanded) {
    deltas.push({ field: 'expanded', before: before.expanded, after: after.expanded });
  }
  const prevOptions = before.options ?? [];
  const nextOptions = after.options ?? [];
  if (!optionsEqual(prevOptions, nextOptions)) {
    const beforeSelected = prevOptions.filter(o => o.selected);
    const afterSelected = nextOptions.filter(o => o.selected);
    const selectionChanged = !selectedOptionsEqual(beforeSelected, afterSelected);
    const prevIndexed = indexOptions(prevOptions);
    const nextIndexed = indexOptions(nextOptions);
    const addedOptions: ElementOptionInfo[] = [];
    const disabledChanged: OptionDisabledDelta[] = [];
    for (const [key, option] of nextIndexed) {
      const prev = prevIndexed.get(key);
      if (!prev) {
        addedOptions.push(option);
      } else if (prev.disabled !== option.disabled) {
        disabledChanged.push({ option, disabled: option.disabled });
      }
    }
    const removedOptions: ElementOptionInfo[] = [];
    for (const [key, option] of prevIndexed) {
      if (!nextIndexed.has(key)) removedOptions.push(option);
    }
    const orderOrMetaChanged =
      !selectionChanged && addedOptions.length === 0 && removedOptions.length === 0 && disabledChanged.length === 0;
    deltas.push({
      field: 'options',
      beforeSelected,
      afterSelected,
      selectionChanged,
      addedOptions,
      removedOptions,
      disabledChanged,
      orderOrMetaChanged,
      afterCount: nextOptions.length,
    });
  }
  return deltas;
}

const elementIdentity = (el: ElementInfo, ordinal: number) =>
  `${el.frame}|${el.role}|${el.tag}|${el.fieldName ?? ''}|${el.inputType}|${el.name}|#${ordinal}`;

function indexElements(elements: ElementInfo[]): Map<string, ElementInfo> {
  const counts = new Map<string, number>();
  const map = new Map<string, ElementInfo>();
  for (const el of elements) {
    const base = `${el.frame}|${el.role}|${el.tag}|${el.fieldName ?? ''}|${el.inputType}|${el.name}`;
    const ord = counts.get(base) ?? 0;
    counts.set(base, ord + 1);
    map.set(elementIdentity(el, ord), el);
  }
  return map;
}

const textKey = (t: TextEvidence) => `${t.frame}|${t.role}|${t.attribute ?? ''}|${t.text}`;

/**
 * Computes a compact semantic diff between two Snapshots (added/removed/changed controls and texts),
 * drastically reducing token overhead for multi-step agent loops.
 */
export function diffSnapshots(previous: Snapshot | undefined, current: Snapshot): SnapshotDiff {
  if (!previous) {
    return {
      urlChanged: true,
      toUrl: current.url,
      titleChanged: true,
      toTitle: current.title,
      addedElements: current.elements,
      removedElements: [],
      changedElements: [],
      addedTexts: current.texts,
      removedTexts: [],
      summary: {
        addedElements: current.elements.length,
        removedElements: 0,
        changedElements: 0,
        addedTexts: current.texts.length,
        removedTexts: 0,
      },
    };
  }

  const prevEls = indexElements(previous.elements);
  const currEls = indexElements(current.elements);

  const addedElements: ElementInfo[] = [];
  const changedElements: ElementChange[] = [];
  for (const [key, el] of currEls) {
    const before = prevEls.get(key);
    if (!before) {
      addedElements.push(el);
    } else if (computeElementStateDeltas(before, el).length > 0) {
      changedElements.push({
        key,
        before: {
          disabled: before.disabled,
          readOnly: before.readOnly,
          filled: before.filled,
          checked: before.checked,
          expanded: before.expanded,
          ...(before.options !== undefined ? { options: before.options } : {}),
        },
        after: {
          id: el.id,
          role: el.role,
          name: el.name,
          disabled: el.disabled,
          readOnly: el.readOnly,
          filled: el.filled,
          checked: el.checked,
          expanded: el.expanded,
          ...(el.options !== undefined ? { options: el.options } : {}),
          ...(el.context ? { context: el.context } : {}),
          ...(el.formName ? { formName: el.formName } : {}),
        },
      });
    }
  }

  const removedElements: SnapshotDiff['removedElements'] = [];
  for (const [key, el] of prevEls) {
    if (!currEls.has(key)) {
      removedElements.push({
        frame: el.frame,
        role: el.role,
        name: el.name,
        tag: el.tag,
        fieldName: el.fieldName,
        ...(el.context ? { context: el.context } : {}),
        ...(el.formName ? { formName: el.formName } : {}),
      });
    }
  }

  const prevTextCounts = new Map<string, number>();
  for (const t of previous.texts) {
    const k = textKey(t);
    prevTextCounts.set(k, (prevTextCounts.get(k) ?? 0) + 1);
  }
  const addedTexts: TextEvidence[] = [];
  for (const t of current.texts) {
    const k = textKey(t);
    const count = prevTextCounts.get(k) ?? 0;
    if (count > 0) prevTextCounts.set(k, count - 1);
    else addedTexts.push(t);
  }

  const currTextCounts = new Map<string, number>();
  for (const t of current.texts) {
    const k = textKey(t);
    currTextCounts.set(k, (currTextCounts.get(k) ?? 0) + 1);
  }
  const removedTexts: SnapshotDiff['removedTexts'] = [];
  for (const t of previous.texts) {
    const k = textKey(t);
    const count = currTextCounts.get(k) ?? 0;
    if (count > 0) currTextCounts.set(k, count - 1);
    else removedTexts.push({ frame: t.frame, role: t.role, text: t.text });
  }

  return {
    urlChanged: previous.url !== current.url,
    fromUrl: previous.url,
    toUrl: current.url,
    titleChanged: previous.title !== current.title,
    toTitle: current.title,
    addedElements,
    removedElements,
    changedElements,
    addedTexts,
    removedTexts,
    summary: {
      addedElements: addedElements.length,
      removedElements: removedElements.length,
      changedElements: changedElements.length,
      addedTexts: addedTexts.length,
      removedTexts: removedTexts.length,
    },
  };
}
