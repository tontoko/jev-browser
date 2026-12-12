import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import {
  buildFrameDescriptor,
  exportPlaywrightCode,
  matchSemanticElement,
  normalizeFrameDescriptor,
  resolveFrameIndex,
} from '../dist/index.js';
import { repairStepTarget } from '../dist/trajectory/repair.js';

function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeButton(id, frame, name, context = '') {
  return {
    id,
    frame,
    role: 'button',
    name,
    context,
    tag: 'button',
    inputType: '',
    disabled: false,
    readOnly: false,
    fillable: false,
  };
}

function makeSnapshot(frames, elements) {
  return {
    id: 'snap-1',
    url: 'http://127.0.0.1:8080/checkout',
    title: 'Checkout',
    frames,
    elements,
    texts: [],
    truncated: false,
    truncatedElements: false,
    truncatedTexts: false,
    scroll: { y: 0, maxY: 0, height: 720 },
  };
}

describe('Stable frame identity rails & PBT', () => {
  test('PBT: FrameDescriptor matching survives arbitrary iframe insertions, removals, and reorderings without clicking wrong sibling', () => {
    const rng = createRng(0x4652414d);
    const mainFrame = {
      isMain: true,
      name: '',
      url: 'http://127.0.0.1:<port>/app',
      srcdoc: false,
      title: 'App',
      path: [],
    };
    const checkoutDesc = {
      isMain: false,
      name: 'checkout-frame',
      url: 'http://127.0.0.1:<port>/widgets/checkout',
      srcdoc: false,
      title: 'Checkout Widget',
      path: ['checkout-frame'],
    };
    const spec = {
      frame: 1,
      frameDescriptor: checkoutDesc,
      role: 'button',
      name: 'Pay now',
      tag: 'button',
    };

    for (let i = 0; i < 150; i += 1) {
      const siblingCount = 1 + Math.floor(rng() * 5);
      const siblings = Array.from({ length: siblingCount }, (_, idx) => ({
        isMain: false,
        name: `ad-banner-${i}-${idx}`,
        url: `http://127.0.0.1:<port>/ads/banner-${idx}`,
        srcdoc: false,
        title: `Promo ${idx}`,
        path: [`ad-banner-${i}-${idx}`],
      }));
      const insertAt = Math.floor(rng() * (siblings.length + 1));
      const subframes = [...siblings.slice(0, insertAt), checkoutDesc, ...siblings.slice(insertAt)];
      const frames = [mainFrame, ...subframes];
      const expectedFrameIndex = insertAt + 1;

      // Every frame (including main and all sibling ads) contains an identical "Pay now" button!
      const elements = frames.map((_, idx) => makeButton(`btn_${idx}`, idx, 'Pay now'));
      const snapshot = makeSnapshot(frames, elements);

      assert.equal(resolveFrameIndex(frames, checkoutDesc), expectedFrameIndex, `iteration ${i}: wrong frame resolved`);
      const matched = matchSemanticElement(snapshot, spec);
      assert.equal(matched?.id, `btn_${expectedFrameIndex}`, `iteration ${i}: must click checkout button, never sibling`);
    }
  });

  test('resolveFrameIndex enforces main vs subframe tier isolation and returns undefined on ambiguity', () => {
    const main = { isMain: true, name: 'checkout', url: 'https://shop.example/checkout', srcdoc: false, title: 'Checkout', path: [] };
    const subA = { isMain: false, name: 'checkout', url: 'https://pay.example/form', srcdoc: false, title: 'Pay', path: ['checkout'] };
    const subDup = { ...subA };
    const srcdocBanner = { isMain: false, name: '', url: 'about:srcdoc', srcdoc: true, title: 'Promo Banner', path: ['about:srcdoc'] };
    const srcdocCheckout = { isMain: false, name: '', url: 'about:srcdoc', srcdoc: true, title: 'Checkout Form', path: ['about:srcdoc'] };

    // Main-frame locator never matches subframe even with identical name
    assert.equal(resolveFrameIndex([main, subA], main), 0);
    assert.equal(resolveFrameIndex([subA], main), undefined);

    // Subframe locator never matches main frame
    assert.equal(resolveFrameIndex([main], subA), undefined);

    // Duplicate identical subframes are ambiguous -> undefined (never guess!)
    assert.equal(resolveFrameIndex([main, subA, subDup], subA), undefined);

    // Unnamed srcdoc frames with distinct titles disambiguate cleanly
    assert.equal(resolveFrameIndex([main, srcdocBanner, srcdocCheckout], srcdocCheckout), 2);
    // Unnamed srcdoc frames with identical empty titles are ambiguous -> undefined
    const unnamedA = { isMain: false, name: '', url: 'about:srcdoc', srcdoc: true, title: '', path: ['about:srcdoc'] };
    assert.equal(resolveFrameIndex([main, unnamedA, { ...unnamedA }], unnamedA), undefined);

    // Fallback ranking: name-only when URL shifts, URL-only when name changes, title-only when URL+name shift
    const shiftedUrl = { ...subA, url: 'https://pay.example/v2/form' };
    assert.equal(resolveFrameIndex([main, shiftedUrl], subA), 1);

    const renamed = { isMain: false, name: 'new-name', url: 'https://pay.example/form', srcdoc: false, title: 'Other', path: ['new-name'] };
    assert.equal(resolveFrameIndex([main, renamed], { ...subA, name: '' }), 1);

    const movedTitle = { isMain: false, name: 'other', url: 'https://other.example/x', srcdoc: false, title: 'Checkout Form', path: ['other'] };
    assert.equal(resolveFrameIndex([main, srcdocBanner, movedTitle], srcdocCheckout), 2);
  });

  test('matchSemanticElement keeps legacy v1 positional fallback when frameDescriptor is omitted', () => {
    const snapshot = makeSnapshot(
      [
        { isMain: true, name: '', url: 'http://127.0.0.1:<port>/', srcdoc: false, title: 'Home', path: [] },
        { isMain: false, name: 'widget', url: 'http://127.0.0.1:<port>/widget', srcdoc: false, title: 'Widget', path: ['widget'] },
      ],
      [makeButton('b0', 0, 'Submit'), makeButton('b1', 1, 'Submit')],
    );
    const matched = matchSemanticElement(snapshot, { frame: 1, role: 'button', name: 'Submit', tag: 'button' });
    assert.equal(matched?.id, 'b1');
  });

  test('buildFrameDescriptor and normalizeFrameDescriptor strip credentials, volatile tokens, and PII', () => {
    const parentFrame = { parentFrame: () => null, name: () => '', url: () => 'https://user:pass@app.example/home?api_key=sk_live_secret1234567890' };
    const childFrame = {
      parentFrame: () => parentFrame,
      name: () => 'checkout',
      url: () => 'https://alice:hunter2@pay.example:443/embed/550e8400-e29b-41d4-a716-446655440000?token=secret999&client_secret=topsecret&plan=pro',
    };
    const desc = buildFrameDescriptor(childFrame, 'Checkout Bearer abcdef1234567890123456');
    const serialized = JSON.stringify(desc);
    assert.equal(desc.isMain, false);
    assert.equal(desc.name, 'checkout');
    assert.equal(desc.srcdoc, false);
    assert.deepEqual(desc.path, ['checkout']);
    assert.equal(serialized.includes('alice'), false);
    assert.equal(serialized.includes('hunter2'), false);
    assert.equal(serialized.includes('secret999'), false);
    assert.equal(serialized.includes('topsecret'), false);
    assert.equal(serialized.includes('abcdef1234567890123456'), false);
    assert.equal(desc.url.includes('plan=pro'), true);

    const renorm = normalizeFrameDescriptor(desc);
    assert.deepEqual(renorm, desc);
  });

  test('repairStepTarget selects descriptor-matched frame or same-tier frames annotated with frame metadata', async () => {
    const main = { isMain: true, name: '', url: 'http://127.0.0.1:<port>/', srcdoc: false, title: 'Main', path: [] };
    const banner = { isMain: false, name: 'promo-banner', url: 'http://127.0.0.1:<port>/banner', srcdoc: false, title: 'Promo', path: ['promo-banner'] };
    const checkout = { isMain: false, name: 'checkout-v2', url: 'http://127.0.0.1:<port>/checkout-v2', srcdoc: false, title: 'Order Payment', path: ['checkout-v2'] };
    const snapshot = makeSnapshot(
      [main, banner, checkout],
      [
        makeButton('main_btn', 0, 'Pay now'),
        makeButton('banner_btn', 1, 'Close promo'),
        makeButton('checkout_btn', 2, 'Complete order'),
      ],
    );

    let capturedRequest;
    const repairEngine = {
      async decide(request) {
        capturedRequest = request;
        const choice = Object.entries(request.questions.repair_target.criteria).find(
          ([, c]) => typeof c === 'object' && c.name === 'Complete order',
        )?.[0] ?? '__none__';
        return { answers: { repair_target: { choice, confidence: 0.96 } }, model: 'test-repair' };
      },
    };

    const step = {
      route: 'http://127.0.0.1:<port>/',
      kind: 'click',
      locator: {
        frame: 1,
        frameDescriptor: {
          isMain: false,
          name: 'checkout-v1',
          url: 'http://127.0.0.1:<port>/checkout-v1',
          srcdoc: false,
          title: 'Old Payment',
          path: ['checkout-v1'],
        },
        role: 'button',
        name: 'Pay now',
        tag: 'button',
      },
    };

    const repaired = await repairStepTarget(snapshot, step, 'Pay for order', repairEngine, 0.85, new AbortController().signal);
    assert.equal(repaired?.element.id, 'checkout_btn');
    const criteriaEntries = Object.values(capturedRequest.questions.repair_target.criteria).filter(c => typeof c === 'object');
    // Main frame button must NOT be mixed into subframe repair candidates
    assert.equal(criteriaEntries.some(c => c.name === 'Pay now'), false);
    // Subframe candidates must carry frame metadata
    const checkoutCandidate = criteriaEntries.find(c => c.name === 'Complete order');
    assert.equal(checkoutCandidate?.frame?.name, 'checkout-v2');
    assert.equal(checkoutCandidate?.frame?.title, 'Order Payment');
  });

  test('exportPlaywrightCode emits page.frame({ name }) or page.frame({ url }) when frameDescriptor provides a stable identifier', () => {
    const record = {
      version: 1,
      key: 'framecodegen1234',
      instruction: 'Complete embedded checkout',
      startRoute: 'https://shop.example/cart',
      recordedAt: '2026-12-12T00:00:00Z',
      steps: [
        {
          route: 'https://shop.example/cart',
          kind: 'click',
          locator: {
            frame: 0,
            frameDescriptor: { isMain: true, name: '', url: 'https://shop.example/cart', srcdoc: false, title: 'Cart', path: [] },
            role: 'button',
            name: 'Open checkout',
            tag: 'button',
          },
        },
        {
          route: 'https://shop.example/cart',
          kind: 'click',
          locator: {
            frame: 2,
            frameDescriptor: { isMain: false, name: 'checkout-frame', url: 'https://pay.example/form', srcdoc: false, title: 'Pay', path: ['checkout-frame'] },
            role: 'button',
            name: 'Pay now',
            tag: 'button',
          },
        },
        {
          route: 'https://shop.example/cart',
          kind: 'click',
          locator: {
            frame: 3,
            frameDescriptor: { isMain: false, name: '', url: 'https://auth.example/3ds', srcdoc: false, title: '3DS', path: ['https://auth.example/3ds'] },
            role: 'button',
            name: 'Approve',
            tag: 'button',
          },
        },
        {
          route: 'https://shop.example/cart',
          kind: 'click',
          locator: { frame: 1, role: 'button', name: 'Legacy', tag: 'button' },
        },
      ],
    };

    const code = exportPlaywrightCode(record, { format: 'steps' });
    assert.match(code, /await page\.getByRole\("button", \{ name: "Open checkout", exact: true \}\)\.click\(\);/);
    assert.match(code, /await page\.frame\(\{ name: "checkout-frame" \}\)!\.getByRole\("button", \{ name: "Pay now", exact: true \}\)\.click\(\);/);
    assert.match(code, /await page\.frame\(\{ url: "https:\/\/auth\.example\/3ds" \}\)!\.getByRole\("button", \{ name: "Approve", exact: true \}\)\.click\(\);/);
    assert.match(code, /await page\.frames\(\)\[1\]!\.getByRole\("button", \{ name: "Legacy", exact: true \}\)\.click\(\);/);
  });

  test('Static rail: currentSemanticEvidence never indexes page.frames() positionally and dom.ts shares pushProgressPart', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const observationSrc = readFileSync(path.join(repoRoot, 'src/observation.ts'), 'utf8');
    const fnStart = observationSrc.indexOf('export async function currentSemanticEvidence(');
    assert.ok(fnStart >= 0, 'currentSemanticEvidence must exist in src/observation.ts');
    const fnEnd = observationSrc.indexOf('\nexport ', fnStart + 1);
    const fnBody = observationSrc.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined);
    assert.equal(/page\.frames\(\)\s*\[/.test(fnBody), false, 'currentSemanticEvidence must not index page.frames() positionally');
    assert.equal(fnBody.includes('page.frames().includes(ref.frame)'), true, 'currentSemanticEvidence must verify live frame membership');

    const domSrc = readFileSync(path.join(repoRoot, 'src/dom.ts'), 'utf8');
    assert.equal(domSrc.includes('function pushProgressPart('), true, 'src/dom.ts must share pushProgressPart between progressChanged and observe');
    const progressCalls = domSrc.match(/pushProgressPart\(/g) ?? [];
    assert.ok(progressCalls.length >= 3, 'pushProgressPart must be defined once and called in both progressChanged() and observe()');
  });
});
