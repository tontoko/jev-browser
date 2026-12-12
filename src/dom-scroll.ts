// Pure browser helper bundled into JevDOM (zero Node APIs).

export const MAX_SCROLL_CONTAINERS_PER_FRAME = 12;

export interface RawScrollContainer {
  description: {
    info: {
      role: string;
      name: string;
      context: string;
      tag: string;
      inputType: string;
      fieldName: string;
      popup?: string;
      controls: string[];
      expanded: boolean;
      listboxId?: string;
      formId?: string;
      formName?: string;
      required: boolean;
      disabled: boolean;
      readOnly: boolean;
      fillable: boolean;
      checked?: boolean | 'mixed';
      filled?: boolean;
      options?: { index: number; label: string; value: string; selected: boolean; disabled: boolean }[];
      multiple?: boolean;
    };
    signature: string;
    connected: boolean;
    visible: boolean;
  };
  role: string;
  name: string;
  context: string;
  tag: string;
  y: number;
  maxY: number;
  height: number;
  isScopeRoot: boolean;
}

interface Candidate {
  el: Element;
  width: number;
  height: number;
  area: number;
  y: number;
  maxY: number;
  isScopeRoot: boolean;
  domIndex: number;
}

const SCROLLABLE_OVERFLOW = new Set(['auto', 'scroll', 'overlay']);
const EXCLUDED_SCROLL_TAGS = new Set(['TEXTAREA', 'SELECT', 'INPUT']);

function isScrollContainerElement(el: Element): boolean {
  if (el === document.documentElement || el === document.scrollingElement) return false;
  if (EXCLUDED_SCROLL_TAGS.has(el.tagName)) return false;
  const overflowY = getComputedStyle(el).overflowY;
  if (!SCROLLABLE_OVERFLOW.has(overflowY)) return false;
  return el.clientHeight > 0 && el.clientWidth > 0 && el.scrollHeight - el.clientHeight > 1;
}

export function collectScrollContainers<D extends RawScrollContainer['description']>(
  visited: Iterable<Element>,
  visible: (el: Element) => boolean,
  describe: (el: Element) => D,
  contextText: (el: Element | null | undefined) => string,
  normalize: (text: string | null | undefined) => string,
  scopedRoots?: Element[],
): { scrollNodes: Element[]; scrollContainers: RawScrollContainer[] } {
  const scopeSet = scopedRoots?.length ? new Set(scopedRoots) : undefined;
  const raw: Candidate[] = [];
  let domIndex = 0;
  for (const el of visited) {
    if (!visible(el) || !isScrollContainerElement(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    raw.push({
      el,
      width: rect.width,
      height: rect.height,
      area: rect.width * rect.height,
      y: Math.round(el.scrollTop),
      maxY: Math.max(0, Math.round(el.scrollHeight - el.clientHeight)),
      isScopeRoot: scopeSet ? scopeSet.has(el) : false,
      domIndex: domIndex++,
    });
  }

  // Exclude redundant outer wrappers that mirror a descendant container's box and scroll range.
  const deduped = raw.filter((outer) => {
    if (outer.isScopeRoot) return true;
    return !raw.some(
      (inner) =>
        inner !== outer &&
        outer.el.contains(inner.el) &&
        Math.abs(outer.width - inner.width) <= 4 &&
        Math.abs(outer.height - inner.height) <= 4 &&
        Math.abs(outer.maxY - inner.maxY) <= 4,
    );
  });

  deduped.sort((a, b) => {
    if (a.isScopeRoot !== b.isScopeRoot) return a.isScopeRoot ? -1 : 1;
    if (b.area !== a.area) return b.area - a.area;
    return a.domIndex - b.domIndex;
  });

  const bounded = deduped.slice(0, MAX_SCROLL_CONTAINERS_PER_FRAME);
  const scrollNodes: Element[] = [];
  const scrollContainers: RawScrollContainer[] = [];
  for (const candidate of bounded) {
    const description = describe(candidate.el);
    const heading = normalize(candidate.el.querySelector('h1,h2,h3,h4,legend')?.textContent);
    const ownContext = normalize(contextText(candidate.el)).slice(0, 300);
    scrollNodes.push(candidate.el);
    scrollContainers.push({
      description,
      role: description.info.role || candidate.el.tagName.toLowerCase(),
      name: description.info.name || heading,
      context: ownContext || description.info.context,
      tag: candidate.el.tagName.toLowerCase(),
      y: candidate.y,
      maxY: candidate.maxY,
      height: Math.round(candidate.el.clientHeight),
      isScopeRoot: candidate.isScopeRoot,
    });
  }
  return { scrollNodes, scrollContainers };
}
