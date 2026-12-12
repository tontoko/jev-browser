// Pure browser composed-tree inspection helpers bundled into JevDOM. Zero Node APIs.

const NON_CONTENT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME']);
const READ_SKIP_TAGS = new Set(['NAV', 'HEADER', 'FOOTER', 'ASIDE', ...NON_CONTENT_TAGS]);
const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'TR', 'SECTION', 'ARTICLE', 'BR']);
const HEADING_TAG_RE = /^H[1-6]$/;
const TOP_HEADING_TAG_RE = /^H[1-3]$/;

export interface FrameContentResult {
  title: string;
  headings: string[];
  text: string;
}

export interface FrameActiveElement {
  tag: string;
  id: string;
  role: string;
  name: string;
}

export interface FrameDiagnosticsResult {
  readyState: string;
  forms: number;
  inputs: number;
  buttons: number;
  links: number;
  iframes: number;
  dialogs: number;
  modals: string[];
  headings: string[];
  hasFocus: boolean;
  activeElement: FrameActiveElement | null;
}

function normalizeText(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function isInert(el: Element): boolean {
  if (el.closest('[inert]')) return true;
  const root = el.getRootNode();
  return root instanceof ShadowRoot && isInert(root.host);
}

function isHiddenElement(el: Element, checkOpacity = false): boolean {
  if (el.hasAttribute('hidden') || isInert(el)) return true;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return true;
  if (checkOpacity && style.opacity === '0') return true;
  return false;
}

function isHiddenInComposedAncestry(el: Element, checkOpacity = false): boolean {
  let current: Element | null = el;
  while (current) {
    if (isHiddenElement(current, checkOpacity)) return true;
    if (current.parentElement) {
      current = current.parentElement;
    } else {
      const root = current.getRootNode();
      current = root instanceof ShadowRoot ? root.host : null;
    }
  }
  return false;
}

function composedChildren(el: Element): Node[] {
  if (el instanceof HTMLSlotElement) {
    const assigned = el.assignedNodes({ flatten: true });
    return assigned.length > 0 ? assigned : Array.from(el.childNodes);
  }
  if (el.shadowRoot) {
    return Array.from(el.shadowRoot.childNodes);
  }
  return Array.from(el.childNodes);
}

/** Extract visible text from an element across open ShadowRoot and <slot> projections. */
function composedText(root: Node, skipTags: ReadonlySet<string> = NON_CONTENT_TAGS): string {
  const parts: string[] = [];
  const visited = new Set<Node>();
  const walk = (node: Node): void => {
    if (visited.has(node)) return;
    visited.add(node);
    if (node.nodeType === Node.TEXT_NODE) {
      const text = normalizeText(node.textContent);
      if (text) parts.push(text);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (skipTags.has(el.tagName) || isHiddenElement(el)) return;
    for (const child of composedChildren(el)) walk(child);
  };
  walk(root);
  return normalizeText(parts.join(' '));
}

export function readFrameContent(): FrameContentResult {
  const headings: string[] = [];
  const headingRoot = document.body ?? document.documentElement;
  if (headingRoot) {
    const visitedHeadings = new Set<Node>();
    const walkHeadings = (node: Node): void => {
      if (headings.length >= 20 || visitedHeadings.has(node)) return;
      visitedHeadings.add(node);
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      if (NON_CONTENT_TAGS.has(el.tagName) || isHiddenElement(el)) return;
      if (TOP_HEADING_TAG_RE.test(el.tagName)) {
        const headingText = composedText(el);
        if (headingText) headings.push(headingText);
        return;
      }
      for (const child of composedChildren(el)) walkHeadings(child);
    };
    walkHeadings(headingRoot);
  }

  const root = document.querySelector('main, article, [role=main]') ?? document.body ?? document.documentElement;
  const parts: string[] = [];
  if (root) {
    const visited = new Set<Node>();
    const walk = (node: Node): void => {
      if (visited.has(node)) return;
      visited.add(node);
      if (node.nodeType === Node.TEXT_NODE) {
        const text = normalizeText(node.textContent);
        if (text) parts.push(text);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node as Element;
      if (READ_SKIP_TAGS.has(el.tagName) || isHiddenElement(el)) return;
      if (HEADING_TAG_RE.test(el.tagName)) {
        const level = Number(el.tagName[1]);
        const headingText = composedText(el);
        if (headingText) parts.push(`\n${'#'.repeat(level)} ${headingText}\n`);
        return;
      }
      for (const child of composedChildren(el)) walk(child);
      if (BLOCK_TAGS.has(el.tagName)) parts.push('\n');
    };
    walk(root);
  }

  const text = parts
    .join(' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  return {
    title: document.title || '',
    headings,
    text,
  };
}

export function diagnoseFrame(): FrameDiagnosticsResult {
  let forms = 0;
  let inputs = 0;
  let buttons = 0;
  let links = 0;
  let iframes = 0;
  let dialogs = 0;
  const modals: string[] = [];
  const headings: string[] = [];
  const visited = new Set<Element>();

  const walkElements = (node: ParentNode): void => {
    for (const child of Array.from(node.children)) {
      if (visited.has(child)) continue;
      visited.add(child);
      if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE' || child.tagName === 'NOSCRIPT' || child.tagName === 'TEMPLATE') {
        continue;
      }
      if (child.tagName === 'FORM') forms++;
      if (child.matches('input, textarea, select')) inputs++;
      if (child.matches('button, [role=button], input[type=submit], input[type=button]')) buttons++;
      if (child.matches('a[href]')) links++;
      if (child.tagName === 'IFRAME') iframes++;
      if (
        child.matches('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]') &&
        !isHiddenInComposedAncestry(child, true)
      ) {
        dialogs++;
        if (modals.length < 5) {
          const label = normalizeText(child.getAttribute('aria-label') || composedText(child) || child.textContent).slice(0, 140);
          if (label) modals.push(label);
        }
      }
      if (headings.length < 10 && TOP_HEADING_TAG_RE.test(child.tagName) && !isHiddenInComposedAncestry(child)) {
        const headingText = composedText(child);
        if (headingText) headings.push(headingText);
      }
      if (child.shadowRoot) walkElements(child.shadowRoot);
      walkElements(child);
    }
  };

  if (document.documentElement) walkElements(document.documentElement);

  let ae: Element | null = document.activeElement;
  while (ae?.shadowRoot?.activeElement) {
    ae = ae.shadowRoot.activeElement;
  }
  const activeElement: FrameActiveElement | null =
    ae && ae !== document.body && ae !== document.documentElement
      ? {
          tag: ae.tagName.toLowerCase(),
          id: ae.id || '',
          role: ae.getAttribute('role') || '',
          name: (ae.getAttribute('aria-label') || (ae as HTMLInputElement).name || '').slice(0, 80),
        }
      : null;

  return {
    readyState: document.readyState,
    forms,
    inputs,
    buttons,
    links,
    iframes,
    dialogs,
    modals,
    headings,
    hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : false,
    activeElement,
  };
}
