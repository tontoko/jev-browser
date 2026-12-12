import type { ElementInfo, Snapshot, TextEvidence } from './types.js';

export interface ElementOptionSummary {
  count: number;
  selected: { label: string; value: string }[];
  disabled: { label: string; value: string }[];
}

export interface ElementChange {
  key: string;
  before: Pick<ElementInfo, 'disabled' | 'readOnly' | 'filled' | 'checked' | 'expanded'> & {
    options?: ElementOptionSummary;
  };
  after: Pick<ElementInfo, 'id' | 'role' | 'name' | 'disabled' | 'readOnly' | 'filled' | 'checked' | 'expanded'> & {
    options?: ElementOptionSummary;
  };
}

export interface SnapshotDiff {
  urlChanged: boolean;
  fromUrl?: string;
  toUrl: string;
  titleChanged: boolean;
  toTitle: string;
  addedElements: ElementInfo[];
  removedElements: Pick<ElementInfo, 'frame' | 'role' | 'name' | 'tag' | 'fieldName'>[];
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

function optionsEqual(a: ElementInfo['options'], b: ElementInfo['options']): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const oa = listA[i];
    const ob = listB[i];
    if (
      !oa ||
      !ob ||
      oa.index !== ob.index ||
      oa.value !== ob.value ||
      oa.label !== ob.label ||
      oa.selected !== ob.selected ||
      oa.disabled !== ob.disabled
    ) {
      return false;
    }
  }
  return true;
}

function summarizeOptions(options: ElementInfo['options']): ElementOptionSummary {
  const list = options ?? [];
  return {
    count: list.length,
    selected: list.filter(o => o.selected).map(o => ({ label: o.label, value: o.value })),
    disabled: list.filter(o => o.disabled).map(o => ({ label: o.label, value: o.value })),
  };
}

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
    } else {
      const optionsChanged = !optionsEqual(before.options, el.options);
      if (
        before.disabled !== el.disabled ||
        before.readOnly !== el.readOnly ||
        before.filled !== el.filled ||
        before.checked !== el.checked ||
        before.expanded !== el.expanded ||
        optionsChanged
      ) {
        changedElements.push({
          key,
          before: {
            disabled: before.disabled,
            readOnly: before.readOnly,
            filled: before.filled,
            checked: before.checked,
            expanded: before.expanded,
            ...(optionsChanged ? { options: summarizeOptions(before.options) } : {}),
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
            ...(optionsChanged ? { options: summarizeOptions(el.options) } : {}),
          },
        });
      }
    }
  }

  const removedElements: SnapshotDiff['removedElements'] = [];
  for (const [key, el] of prevEls) {
    if (!currEls.has(key)) {
      removedElements.push({ frame: el.frame, role: el.role, name: el.name, tag: el.tag, fieldName: el.fieldName });
    }
  }

  const prevTextSet = new Map(previous.texts.map(t => [textKey(t), t]));
  const currTextSet = new Map(current.texts.map(t => [textKey(t), t]));
  const addedTexts = current.texts.filter(t => !prevTextSet.has(textKey(t)));
  const removedTexts = previous.texts
    .filter(t => !currTextSet.has(textKey(t)))
    .map(t => ({ frame: t.frame, role: t.role, text: t.text }));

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
