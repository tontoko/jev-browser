// Pure browser DOM helpers for detecting virtualized record containers. Zero Node APIs.

function parseAriaInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

export function parsePositiveAriaInt(raw: string | null): number | undefined {
  const value = parseAriaInt(raw);
  return value !== undefined && value >= 1 ? value : undefined;
}

function isScrollableY(el: Element): boolean {
  if (el === document.documentElement || el === document.body) return false;
  if (el.scrollHeight <= el.clientHeight + 2) return false;
  const overflowY = getComputedStyle(el).overflowY;
  return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
}

function nearestScrollableAncestor(el: Element): Element | undefined {
  let cur: Element | null = el.parentElement;
  while (cur && cur !== document.documentElement && cur !== document.body) {
    if (isScrollableY(cur)) return cur;
    cur = cur.parentElement;
  }
  return undefined;
}

export function detectVirtualization(
  visited: Set<Element>,
  recordNodes: Element[],
  textNodes: Element[],
): { virtualized: boolean; containers: Element[]; declaredTotal?: number } {
  const containers = new Set<Element>();
  let virtualized = false;
  let declaredTotal: number | undefined;

  const recordContainer = (el: Element) => {
    if (isScrollableY(el)) containers.add(el);
    else {
      const scrollable = nearestScrollableAncestor(el);
      if (scrollable) containers.add(scrollable);
    }
  };

  // 1. Container-level aria-rowcount / aria-setsize checks.
  for (const el of visited) {
    for (const attr of ['aria-rowcount', 'aria-setsize'] as const) {
      const declared = parseAriaInt(el.getAttribute(attr));
      if (declared === undefined) continue;
      if (declared === -1) {
        virtualized = true;
        recordContainer(el);
        continue;
      }
      if (declared <= 0 || recordNodes.includes(el)) continue;
      const mountedInside = recordNodes.filter(r => el.contains(r)).length;
      if (mountedInside < declared) {
        virtualized = true;
        declaredTotal = declaredTotal === undefined ? declared : Math.max(declaredTotal, declared);
        recordContainer(el);
      }
    }
  }

  // 2. Record-level aria-setsize / aria-posinset / aria-rowindex checks, grouped by nearest list/table/scrollable ancestor.
  const groups = new Map<Element, Element[]>();
  for (const r of recordNodes) {
    const host =
      nearestScrollableAncestor(r) ??
      r.closest('[role="list"],[role="listbox"],[role="grid"],[role="table"],[role="treegrid"],ul,ol,tbody') ??
      r.parentElement;
    if (!host) continue;
    const list = groups.get(host);
    if (list) list.push(r);
    else groups.set(host, [r]);
  }

  for (const [host, group] of groups) {
    let maxSetSize = 0;
    let maxPos = 0;
    let minPos = Infinity;
    for (const r of group) {
      const setSize = parseAriaInt(r.getAttribute('aria-setsize'));
      if (setSize === -1) {
        virtualized = true;
        recordContainer(host);
      } else if (setSize !== undefined && setSize > maxSetSize) {
        maxSetSize = setSize;
      }
      const pos = parsePositiveAriaInt(r.getAttribute('aria-posinset')) ?? parsePositiveAriaInt(r.getAttribute('aria-rowindex'));
      if (pos !== undefined) {
        if (pos > maxPos) maxPos = pos;
        if (pos < minPos) minPos = pos;
      }
    }
    if (maxSetSize > group.length) {
      virtualized = true;
      declaredTotal = declaredTotal === undefined ? maxSetSize : Math.max(declaredTotal, maxSetSize);
      recordContainer(host);
    }
    if (maxPos > group.length || (minPos !== Infinity && minPos > 1)) {
      virtualized = true;
      if (maxPos > 0) declaredTotal = declaredTotal === undefined ? maxPos : Math.max(declaredTotal, maxPos);
      recordContainer(host);
    }

    // 3. Scrollable container overflow spacer heuristic (for virtualizers without ARIA counts).
    const scrollable = isScrollableY(host) ? host : nearestScrollableAncestor(host);
    if (scrollable && group.length > 0) {
      const cRect = scrollable.getBoundingClientRect();
      let minTop = Infinity;
      let maxBottom = -Infinity;
      for (const r of group) {
        const rect = r.getBoundingClientRect();
        if (rect.height <= 0) continue;
        const top = rect.top - cRect.top + scrollable.scrollTop;
        const bottom = rect.bottom - cRect.top + scrollable.scrollTop;
        if (top < minTop) minTop = top;
        if (bottom > maxBottom) maxBottom = bottom;
      }
      if (minTop < Infinity && maxBottom > -Infinity) {
        const coveredHeight = Math.max(0, maxBottom - minTop);
        const avgRowHeight = Math.max(16, coveredHeight / group.length);
        const threshold = Math.max(scrollable.clientHeight * 0.5, avgRowHeight * 2);
        const gapAbove = minTop;
        const gapBelow = scrollable.scrollHeight - maxBottom;
        if (gapAbove > threshold || gapBelow > threshold) {
          let nonRecordBottom = maxBottom;
          let nonRecordTop = minTop;
          for (const t of textNodes) {
            if (!scrollable.contains(t) || group.some(r => r === t || r.contains(t))) continue;
            const tRect = t.getBoundingClientRect();
            if (tRect.height <= 0) continue;
            const tTop = tRect.top - cRect.top + scrollable.scrollTop;
            const tBottom = tRect.bottom - cRect.top + scrollable.scrollTop;
            if (tBottom > nonRecordBottom) nonRecordBottom = tBottom;
            if (tTop < nonRecordTop) nonRecordTop = tTop;
          }
          if (nonRecordTop > threshold || scrollable.scrollHeight - nonRecordBottom > threshold) {
            virtualized = true;
            containers.add(scrollable);
          }
        }
      }
    }
  }

  return { virtualized, containers: [...containers], ...(declaredTotal !== undefined ? { declaredTotal } : {}) };
}
