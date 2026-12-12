import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { describe } from 'node:test';
import vm from 'node:vm';

const DOM_BUNDLE = readFileSync(new URL('../dist/dom.bundle.cjs', import.meta.url), 'utf8');

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createMockDomEnv() {
  class MockNode {
    constructor(nodeType, ownerDocument) {
      this.ELEMENT_NODE = 1;
      this.TEXT_NODE = 3;
      this.nodeType = nodeType;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode instanceof MockElement ? this.parentNode : null;
    }
    get isConnected() {
      let n = this;
      while (n) {
        if (n === this.ownerDocument) return true;
        if (n instanceof MockShadowRoot) n = n.host;
        else n = n.parentNode;
      }
      return false;
    }
    getRootNode() {
      let n = this;
      while (n.parentNode) n = n.parentNode;
      return n;
    }
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    contains(other) {
      let n = other;
      while (n) {
        if (n === this) return true;
        n = n.parentNode;
      }
      return false;
    }
  }

  class MockText extends MockNode {
    constructor(text, doc) {
      super(3, doc);
      this.nodeName = '#text';
      this.data = text;
      this.textContent = text;
    }
  }

  class MockShadowRoot extends MockNode {
    constructor(host, doc) {
      super(11, doc);
      this.host = host;
      this.activeElement = null;
    }
    querySelectorAll(selector) {
      return queryAll(this, selector);
    }
    querySelector(selector) {
      return queryAll(this, selector)[0] ?? null;
    }
  }

  class MockElement extends MockNode {
    constructor(tagName, doc, attrs = {}) {
      super(1, doc);
      this.tagName = tagName.toUpperCase();
      this.localName = tagName.toLowerCase();
      this.attrs = new Map(Object.entries(attrs));
      this.shadowRoot = null;
      this.assignedSlot = null;
      this._modal = false;
      this._rect = { left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40 };
    }
    get id() { return this.attrs.get('id') ?? ''; }
    get nodeName() { return this.tagName; }
    get children() { return this.childNodes.filter(n => n instanceof MockElement); }
    get textContent() { return this.childNodes.map(n => n.textContent ?? '').join(''); }
    get innerText() { return this.textContent; }
    getAttribute(name) { return this.attrs.has(name) ? String(this.attrs.get(name)) : null; }
    getAttributeNode(name) { return this.attrs.has(name) ? { value: String(this.attrs.get(name)) } : null; }
    hasAttribute(name) { return this.attrs.has(name); }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    removeAttribute(name) { this.attrs.delete(name); }
    attachShadow() {
      this.shadowRoot = new MockShadowRoot(this, this.ownerDocument);
      return this.shadowRoot;
    }
    getClientRects() { return this._rect.width > 0 && this._rect.height > 0 ? [this._rect] : []; }
    getBoundingClientRect() { return this._rect; }
    matches(selector) {
      return selector.split(',').some(part => matchSimple(this, part.trim()));
    }
    closest(selector) {
      let cur = this;
      while (cur instanceof MockElement) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selector) { return queryAll(this, selector); }
    querySelector(selector) { return queryAll(this, selector)[0] ?? null; }
  }

  class MockHTMLElement extends MockElement {
    constructor(tagName, doc, attrs) {
      super(tagName, doc, attrs);
      this.isContentEditable = false;
    }
  }
  class MockAnchorElement extends MockHTMLElement {}
  class MockInputElement extends MockHTMLElement {}
  class MockTextAreaElement extends MockHTMLElement {}
  class MockSelectElement extends MockHTMLElement {}
  class MockOptGroupElement extends MockHTMLElement {}
  class MockButtonElement extends MockHTMLElement {}

  function matchSimple(el, sel) {
    if (!sel) return false;
    if (sel === '*') return true;
    if (sel === ':modal') return el._modal === true;
    if (sel === ':disabled') return el.hasAttribute('disabled');
    if (sel.startsWith('[') && sel.endsWith(']')) {
      const inner = sel.slice(1, -1);
      const eq = inner.indexOf('=');
      if (eq < 0) return el.hasAttribute(inner);
      const key = inner.slice(0, eq);
      const val = inner.slice(eq + 1).replace(/^["']|["']$/g, '');
      return el.getAttribute(key) === val;
    }
    if (sel.includes(' ')) {
      const parts = sel.split(/\s+/);
      return matchSimple(el, parts[parts.length - 1]);
    }
    return el.localName === sel.toLowerCase();
  }

  function queryAll(root, selector) {
    const out = [];
    const visit = node => {
      for (const child of node.childNodes) {
        if (child instanceof MockElement) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(root);
    return out;
  }

  class MockDocument extends MockNode {
    constructor() {
      super(9, null);
      this.ownerDocument = this;
      this.documentElement = new MockHTMLElement('html', this);
      this.body = new MockHTMLElement('body', this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.activeElement = this.body;
      this.forms = [];
      this._modalStack = [];
    }
    createElement(tag, attrs = {}) {
      const lower = tag.toLowerCase();
      if (lower === 'button') return new MockButtonElement(tag, this, attrs);
      if (lower === 'a') return new MockAnchorElement(tag, this, attrs);
      if (lower === 'input') return new MockInputElement(tag, this, attrs);
      const el = new MockHTMLElement(tag, this, attrs);
      if (lower === 'form') this.forms.push(el);
      return el;
    }
    createText(text) { return new MockText(text, this); }
    showModal(dialog) {
      dialog._modal = true;
      dialog.setAttribute('open', '');
      this._modalStack = this._modalStack.filter(m => m !== dialog);
      this._modalStack.push(dialog);
      this.activeElement = dialog;
    }
    closeModal(dialog) {
      dialog._modal = false;
      dialog.removeAttribute('open');
      this._modalStack = this._modalStack.filter(m => m !== dialog);
      this.activeElement = this._modalStack[this._modalStack.length - 1] ?? this.body;
    }
    elementFromPoint() {
      return this._modalStack[this._modalStack.length - 1] ?? this.body;
    }
    querySelectorAll(selector) { return queryAll(this, selector); }
    querySelector(selector) { return queryAll(this, selector)[0] ?? null; }
  }

  const doc = new MockDocument();
  const sandbox = {
    document: doc,
    location: { href: 'http://127.0.0.1/modal-rail' },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    Element: MockElement,
    HTMLElement: MockHTMLElement,
    HTMLAnchorElement: MockAnchorElement,
    HTMLInputElement: MockInputElement,
    HTMLTextAreaElement: MockTextAreaElement,
    HTMLSelectElement: MockSelectElement,
    HTMLOptGroupElement: MockOptGroupElement,
    HTMLButtonElement: MockButtonElement,
    ShadowRoot: MockShadowRoot,
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      getPropertyValue(prop) { return prop === 'display' ? 'block' : prop === 'visibility' ? 'visible' : ''; },
    }),
    Array,
    Set,
    Map,
    JSON,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  doc.defaultView = sandbox;
  vm.runInNewContext(DOM_BUNDLE, sandbox);
  return { doc, JevDOM: sandbox.JevDOM };
}

function addButton(doc, parent, label, attrs = {}) {
  const btn = doc.createElement('button', { type: 'button', ...attrs });
  btn.appendChild(doc.createText(label));
  parent.appendChild(btn);
  return btn;
}

describe('Native :modal top-layer inertness rail (pure Node, JevDOM bundle)', () => {
  test('PBT: 60 randomized modal topologies never leak background buttons, text, or regions', () => {
    const rng = createRng(0x4d4f4441);
    for (let i = 0; i < 60; i++) {
      const { doc, JevDOM } = createMockDomEnv();
      const form = doc.createElement('form', { 'aria-label': `BgForm-${i}` });
      const bgBtn = addButton(doc, form, `BgConfirm-${i}`);
      const bgParagraph = doc.createElement('p');
      bgParagraph.appendChild(doc.createText(`BgSecret-${i}`));
      form.appendChild(bgParagraph);
      doc.body.appendChild(form);

      const useShadow = rng() < 0.35;
      const stackDepth = 1 + Math.floor(rng() * 3);
      const dialogs = [];
      for (let d = 0; d < stackDepth; d++) {
        const dialog = doc.createElement('dialog', { 'aria-label': `Modal-${i}-${d}` });
        addButton(doc, dialog, `ModalConfirm-${i}-${d}`);
        if (useShadow && d === stackDepth - 1) {
          const host = doc.createElement('div', { id: `host-${i}` });
          doc.body.appendChild(host);
          const shadow = host.attachShadow();
          shadow.appendChild(dialog);
        } else {
          doc.body.appendChild(dialog);
        }
        dialogs.push(dialog);
      }

      // Open dialogs in randomized order (including reverse DOM order)
      const order = rng() < 0.5 ? [...dialogs] : [...dialogs].reverse();
      for (const dlg of order) doc.showModal(dlg);
      const topmost = order[order.length - 1];
      // Also test blurred focus on half the runs so hit-test path is exercised
      if (rng() < 0.5) doc.activeElement = doc.body;

      const observed = JevDOM.observe({ maxElements: 100, maxTexts: 100 });
      const names = observed.elements.map(e => e.info.name);
      const texts = observed.texts.map(t => t.text);
      const regions = JevDOM.regionNodes();

      assert.equal(names.includes(`BgConfirm-${i}`), false, `iter ${i}: leaked background button`);
      assert.equal(texts.some(t => t.includes(`BgSecret-${i}`)), false, `iter ${i}: leaked background text`);
      assert.equal(regions.includes(form), false, `iter ${i}: leaked background form region`);
      assert.equal(JevDOM.isVisible(bgBtn), false, `iter ${i}: isVisible(bgBtn) must be false`);
      assert.equal(JevDOM.describe(bgBtn).visible, false, `iter ${i}: describe(bgBtn).visible must be false`);
      assert.equal(JevDOM.readSemanticText(bgParagraph, 'text'), null, `iter ${i}: readSemanticText leaked background`);
      assert.equal(JevDOM.readLocatorValue(bgBtn, { property: 'text' }).error, 'SEMANTIC_NO_MATCH');

      const topLabel = topmost.getAttribute('aria-label');
      const topIdx = dialogs.indexOf(topmost);
      assert.equal(names.includes(`ModalConfirm-${i}-${topIdx}`), true, `iter ${i}: missing topmost modal button`);
      assert.equal(names.length, 1, `iter ${i}: expected exactly 1 visible button, got ${JSON.stringify(names)}`);
      assert.equal(regions.includes(topmost), true, `iter ${i}: topmost dialog ${topLabel} missing from regions`);

      // Closing topmost modal restores the next lower modal (or background if last)
      doc.closeModal(topmost);
      const afterClose = JevDOM.observe({ maxElements: 100, maxTexts: 100 }).elements.map(e => e.info.name);
      if (order.length > 1) {
        const nextTopIdx = dialogs.indexOf(order[order.length - 2]);
        assert.deepEqual(Array.from(afterClose), [`ModalConfirm-${i}-${nextTopIdx}`], `iter ${i}: parent modal not restored`);
      } else {
        assert.equal(afterClose.includes(`BgConfirm-${i}`), true, `iter ${i}: background not restored after close`);
      }
    }
  });

  test('Non-modal <dialog open> keeps background visible, while [inert] inside modal stays suppressed', () => {
    const { doc, JevDOM } = createMockDomEnv();
    const bgBtn = addButton(doc, doc.body, 'Background Save');
    const nonModal = doc.createElement('dialog', { open: '', 'aria-label': 'Banner' });
    addButton(doc, nonModal, 'Dismiss Banner');
    doc.body.appendChild(nonModal);

    const nonModalObs = JevDOM.observe({ maxElements: 50, maxTexts: 50 });
    const nonModalNames = nonModalObs.elements.map(e => e.info.name);
    assert.ok(nonModalNames.includes('Background Save'));
    assert.ok(nonModalNames.includes('Dismiss Banner'));
    assert.equal(JevDOM.isVisible(bgBtn), true);

    // Explicit [inert] subtree inside an active :modal dialog remains inert
    const modal = doc.createElement('dialog', { 'aria-label': 'Active Modal' });
    addButton(doc, modal, 'Active Modal Button');
    const inertBox = doc.createElement('div', { inert: '' });
    const inertChild = addButton(doc, inertBox, 'Inert Inside Modal');
    modal.appendChild(inertBox);
    doc.body.appendChild(modal);
    doc.showModal(modal);

    const modalObs = JevDOM.observe({ maxElements: 50, maxTexts: 50 });
    assert.deepEqual(Array.from(modalObs.elements, e => e.info.name), ['Active Modal Button']);
    assert.equal(JevDOM.isVisible(inertChild), false);
    assert.equal(JevDOM.isVisible(bgBtn), false);
  });

  test('Mutation self-check: legacy [inert]-only check fails the modal non-leak invariant', () => {
    const legacyInertOnly = el => Boolean(el.closest('[inert]'));
    const { doc } = createMockDomEnv();
    const bgBtn = addButton(doc, doc.body, 'Background');
    const modal = doc.createElement('dialog');
    addButton(doc, modal, 'Confirm');
    doc.body.appendChild(modal);
    doc.showModal(modal);
    assert.equal(legacyInertOnly(bgBtn), false, 'mutation check: [inert]-only logic misses :modal inertness');
  });
});
