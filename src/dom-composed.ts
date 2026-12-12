// Pure browser composed-tree (flat-tree) DOM traversal primitives.
// Centralizes open ShadowRoot and <slot> boundary crossing for src/dom.ts.

/** Returns the flat-tree parent Element, following slot assignment, parentElement, and ShadowRoot.host. */
export function composedParent(node: Node | null | undefined): Element | null {
  if (!node) return null;
  if (node instanceof ShadowRoot) return node.host;
  if ('assignedSlot' in node) {
    const slot = (node as Element | Text).assignedSlot;
    if (slot) return slot;
  }
  if (node.parentElement) return node.parentElement;
  const parent = node.parentNode;
  if (parent instanceof ShadowRoot) return parent.host;
  return null;
}

/** Walks composedParent from el until an element matches selector. */
export function composedClosest(el: Element | null | undefined, selector: string): Element | null {
  let current: Element | null = el ?? null;
  while (current) {
    if (current.matches(selector)) return current;
    current = composedParent(current);
  }
  return null;
}

/** Tests flat-tree containment by walking composedParent from descendant. */
export function composedContains(ancestor: Node | null | undefined, descendant: Node | null | undefined): boolean {
  if (!ancestor || !descendant) return false;
  let current: Node | null = descendant;
  while (current) {
    if (current === ancestor) return true;
    if (!(ancestor instanceof Element) && current.parentNode === ancestor) return true;
    current = composedParent(current);
  }
  return false;
}

/** Yields flat-tree child Elements: open shadowRoot children, flattened slot assignments (or fallback), or regular children. */
export function composedChildElements(node: Element | Document | ShadowRoot): Element[] {
  if (node instanceof Document || node instanceof ShadowRoot) return Array.from(node.children);
  if (node.shadowRoot) return Array.from(node.shadowRoot.children);
  if (node instanceof HTMLSlotElement) {
    const assigned = node.assignedElements({ flatten: true });
    if (assigned.length > 0) return assigned;
    return node.assignedNodes({ flatten: true }).length > 0 ? [] : Array.from(node.children);
  }
  return Array.from(node.children);
}

/** Yields flat-tree child Nodes: open shadowRoot childNodes, flattened slot assignedNodes (or fallback), or regular childNodes. */
export function composedChildNodes(el: Element): Node[] {
  if (el.shadowRoot) return Array.from(el.shadowRoot.childNodes);
  if (el instanceof HTMLSlotElement) {
    const assigned = el.assignedNodes({ flatten: true });
    return assigned.length > 0 ? assigned : Array.from(el.childNodes);
  }
  return Array.from(el.childNodes);
}

/** Returns true when el has a non-empty direct text node in the flat tree (looking through transparent <slot> children). */
export function hasComposedOwnText(el: Element, normalize: (text: string | null | undefined) => string): boolean {
  const stack = composedChildNodes(el);
  for (let i = 0; i < stack.length; i++) {
    const node = stack[i]!;
    if (node.nodeType === Node.TEXT_NODE && normalize(node.textContent)) return true;
    if (node instanceof HTMLSlotElement) {
      for (const slotted of composedChildNodes(node)) stack.push(slotted);
    }
  }
  return false;
}

/** Returns true when el itself or any composed descendant crosses an open shadow root or <slot>. */
export function composedHasShadowOrSlot(el: Element): boolean {
  if (el.shadowRoot || el instanceof HTMLSlotElement) return true;
  const visited = new Set<Element>([el]);
  const stack = composedChildElements(el);
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (current.shadowRoot || current instanceof HTMLSlotElement) return true;
    for (const child of composedChildElements(current)) stack.push(child);
  }
  return false;
}

/** Yields unique Elements in composed-tree pre-order from roots, skipping excludedRoots and their composed subtrees. */
export function* composedElements(
  roots: readonly (Element | Document | ShadowRoot)[],
  excludedRoots?: readonly Element[],
): Generator<Element> {
  const excluded = excludedRoots?.length ? new Set(excludedRoots) : undefined;
  const visited = new Set<Element>();
  const stack: Element[] = [];
  for (let r = roots.length - 1; r >= 0; r--) {
    const root = roots[r]!;
    if (root instanceof Element) {
      if (excludedRoots?.length && excludedRoots.some(ex => composedContains(ex, root))) continue;
      stack.push(root);
    } else {
      const children = composedChildElements(root);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current) || excluded?.has(current)) continue;
    visited.add(current);
    yield current;
    const children = composedChildElements(current);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
}

/** Searches the composed subtree of root for the first descendant matching selector without entering excludedRoots. */
export function composedQueryFirst(
  root: Element | Document | ShadowRoot,
  selector: string,
  excludedRoots?: readonly Element[],
): Element | null {
  const excluded = excludedRoots?.length ? new Set(excludedRoots) : undefined;
  const visited = new Set<Element>();
  const stack = composedChildElements(root).reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current) || excluded?.has(current)) continue;
    visited.add(current);
    if (current.matches(selector)) return current;
    const children = composedChildElements(current);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return null;
}

/** Returns true if any composed descendant of root matches selector without entering excludedRoots. */
export function composedHasMatch(
  root: Element | Document | ShadowRoot,
  selector: string,
  excludedRoots?: readonly Element[],
): boolean {
  return composedQueryFirst(root, selector, excludedRoots) !== null;
}

/** Collects all composed descendants of root matching selector in pre-order without entering excludedRoots. */
export function composedQueryAll(
  root: Element | Document | ShadowRoot,
  selector: string,
  excludedRoots?: readonly Element[],
): Element[] {
  const excluded = excludedRoots?.length ? new Set(excludedRoots) : undefined;
  const visited = new Set<Element>();
  const matches: Element[] = [];
  const stack = composedChildElements(root).reverse();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current) || excluded?.has(current)) continue;
    visited.add(current);
    if (current.matches(selector)) matches.push(current);
    const children = composedChildElements(current);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return matches;
}

/** Preserves form${index} for document.forms and assigns a deterministic unique structural ID for shadow-hosted forms. */
export function composedFormId(form: HTMLFormElement): string {
  const docIndex = Array.from(document.forms).indexOf(form);
  if (docIndex >= 0) return `form${docIndex}`;
  const segments: string[] = [];
  let current: Element | null = form;
  while (current) {
    const parent: ParentNode | null = current.parentNode;
    if (!parent) break;
    const siblings = parent.children;
    let index = -1;
    for (let i = 0; i < siblings.length; i++) {
      if (siblings[i] === current) {
        index = i;
        break;
      }
    }
    if (parent instanceof ShadowRoot) {
      segments.push(`s${index}`);
      current = parent.host;
    } else if (parent instanceof Element) {
      segments.push(String(index));
      current = parent;
    } else {
      segments.push(String(index));
      break;
    }
  }
  segments.reverse();
  return `form_shadow_${segments.join('_')}`;
}
