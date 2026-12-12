import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  formatCompactDiff,
  formatCompactSnapshot,
  JevBrowser,
  MemoryTrajectoryStore,
} from '../dist/index.js';
import { capture, waitForFrameProgress } from '../dist/observation.js';
import { engine, fixtureBrowser, select } from './helpers.mjs';

let browser;
before(async () => {
  browser = await fixtureBrowser();
});
after(async () => {
  await browser?.close();
});

test('snapshot() exposes sparse validation metadata, compact [invalid] flags, and snapshotDiff invalid transitions', async t => {
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => {
    await core.close();
    await page.close();
  });

  await page.setContent(`
    <form>
      <label for="code">Invite Code</label>
      <input id="code" name="code" type="text" pattern="[A-Z]{3}" value="bad" aria-invalid="true" aria-errormessage="err-code" />
      <span id="err-code" role="alert">Must be three uppercase letters</span>

      <label for="qty">Quantity</label>
      <input id="qty" name="qty" type="number" min="1" max="10" value="5" />

      <label for="note">Note</label>
      <input id="note" name="note" type="text" value="ok" aria-errormessage="hidden-err" />
      <span id="hidden-err" hidden>Should not surface when hidden</span>
    </form>
  `);

  const snap1 = await core.snapshot();
  const code = snap1.elements.find(el => el.fieldName === 'code');
  const qty = snap1.elements.find(el => el.fieldName === 'qty');
  const note = snap1.elements.find(el => el.fieldName === 'note');

  assert.ok(code);
  assert.equal(code.invalid, true);
  assert.ok(code.validationMessage && code.validationMessage.length > 0);
  assert.equal(code.errorMessage, 'Must be three uppercase letters');
  assert.deepEqual(code.constraints, { pattern: '[A-Z]{3}' });

  assert.ok(qty);
  assert.equal(qty.invalid, undefined);
  assert.equal(qty.validationMessage, undefined);
  assert.equal(qty.errorMessage, undefined);
  assert.deepEqual(qty.constraints, { min: '1', max: '10' });

  assert.ok(note);
  assert.equal(note.invalid, undefined);
  assert.equal(note.validationMessage, undefined);
  assert.equal(note.errorMessage, undefined);
  assert.equal(note.constraints, undefined);

  const compact = formatCompactSnapshot(snap1).compact;
  assert.match(compact, /"Invite Code" \[.*invalid.*\]/);
  assert.doesNotMatch(compact, /"Quantity" \[.*invalid.*\]/);

  // Prime snapshotDiff baseline, then fix the invalid input.
  await core.snapshotDiff();
  await page.evaluate(() => {
    const input = document.getElementById('code');
    input.value = 'ABC';
    input.setAttribute('aria-invalid', 'false');
    document.getElementById('err-code').hidden = true;
  });

  const diff = await core.snapshotDiff();
  const changed = diff.changedElements.find(ch => ch.after.name === 'Invite Code');
  assert.ok(changed, `expected invalid transition in diff: ${JSON.stringify(diff.changedElements)}`);
  assert.equal(changed.before.invalid, true);
  assert.equal(changed.after.invalid, undefined);
  const compactDiff = formatCompactDiff(diff).compact;
  assert.match(compactDiff, /"Invite Code".*invalid=false/);
});

test('act() returns status validation-blocked on invalid HTML5 submit/Enter and never records blocked submits into trajectory store', async t => {
  const page = await browser.newPage();
  const store = new MemoryTrajectoryStore();
  let submitted = 0;
  const decider = select(candidate => candidate.kind === 'click' && candidate.target?.name === 'Submit');
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
  });

  await page.setContent(`
    <form id="f">
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required value="not-an-email" aria-errormessage="email-err" />
      <span id="email-err">Enter a valid email</span>
      <button type="submit">Submit</button>
    </form>
    <p id="out">idle</p>
    <script>
      document.getElementById('f').addEventListener('submit', e => {
        e.preventDefault();
        document.getElementById('out').textContent = 'submitted';
      });
    </script>
  `);

  const blocked = await core.act('Click Submit', { trajectory: { store, record: true } });
  assert.equal(blocked.status, 'validation-blocked');
  assert.ok(Array.isArray(blocked.validationErrors) && blocked.validationErrors.length === 1);
  assert.equal(blocked.validationErrors[0].fieldName, 'email');
  assert.equal(blocked.validationErrors[0].name, 'Email');
  assert.ok(blocked.validationErrors[0].validationMessage.length > 0);
  assert.equal(blocked.validationErrors[0].errorMessage, 'Enter a valid email');
  assert.equal(await page.locator('#out').textContent(), 'idle');
  assert.equal(store.size, 0, 'blocked submit must not be recorded in trajectory store');

  // Press Enter on the invalid input should also report validation-blocked.
  const enterEngine = select(candidate => candidate.kind === 'press' && candidate.key === 'Enter');
  const coreEnter = new JevBrowser({ page, engine: enterEngine });
  t.after(() => coreEnter.close());
  const blockedEnter = await coreEnter.act('Press Enter on Email', { trajectory: { store, record: true } });
  assert.equal(blockedEnter.status, 'validation-blocked');
  assert.equal(blockedEnter.validationErrors?.[0]?.fieldName, 'email');
  assert.equal(store.size, 0, 'blocked Enter submit must not be recorded in trajectory store');

  // Fix value and submit again: should return executed and record trajectory.
  await page.locator('#email').fill('alice@example.com');
  const ok = await core.act('Click Submit', { trajectory: { store, record: true } });
  assert.equal(ok.status, 'executed');
  assert.equal(ok.validationErrors, undefined);
  assert.equal(await page.locator('#out').textContent(), 'submitted');
  assert.equal(store.size, 1, 'successful submit should be recorded in trajectory store');
  submitted++;
  assert.equal(submitted, 1);
});

test('act() and run() redact caller secret values echoed in validationMessage and errorMessage via privateFilter()', async t => {
  const page = await browser.newPage();
  const secret = 'TOP-SECRET-TOKEN-98765';
  const decider = engine((question, request, name) => {
    if (name === 'action') {
      return candidate => candidate && typeof candidate === 'object' && candidate.kind === 'click' && candidate.target?.name === 'Submit';
    }
    if (name.startsWith('effect_')) return 'commit';
    if (name.startsWith('bind_')) {
      const code = request.state.page.elements.find(el => el.fieldName === 'token');
      return code ? code.id : '__none__';
    }
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: decider });
  t.after(async () => {
    await core.close();
    await page.close();
  });

  await page.setContent(`
    <form id="f">
      <label for="token">Access Token</label>
      <input id="token" name="token" type="text" required aria-errormessage="tok-err" />
      <span id="tok-err"></span>
      <button type="submit">Submit</button>
    </form>
    <script>
      const input = document.getElementById('token');
      const err = document.getElementById('tok-err');
      input.addEventListener('input', () => {
        input.setCustomValidity('Rejected value: ' + input.value);
        err.textContent = 'Invalid token ' + input.value;
      });
    </script>
  `);

  const runResult = await core.run('Submit the access token', {
    values: { token: secret },
    settleTimeoutMs: 50,
  });
  assert.equal(runResult.status, 'stopped');
  assert.equal(runResult.reason, 'validation');
  assert.ok(runResult.blockers && runResult.blockers.length > 0);
  assert.equal(JSON.stringify(runResult).includes(secret), false, 'RunResult must not leak secret in validation/error messages');
  assert.equal(JSON.stringify(decider.requests).includes(secret), false, 'Decision requests must not leak secret');

  const actResult = await core.act('Click Submit', { values: { token: secret } });
  assert.equal(actResult.status, 'validation-blocked');
  assert.equal(JSON.stringify(actResult).includes(secret), false, 'ActResult.validationErrors must redact secrets');
  assert.match(actResult.validationErrors?.[0]?.validationMessage ?? '', /\[input:token\]/);
});

test('run() distinguishes setCustomValidity and aria-invalid validation errors from missing-input', async t => {
  const page = await browser.newPage();
  const submitDecider = engine((_q, request, name) => {
    if (name === 'action') {
      return candidate => candidate && typeof candidate === 'object' && candidate.kind === 'click' && candidate.target?.name === 'Submit';
    }
    if (name.startsWith('effect_')) return 'commit';
    if (name.startsWith('bind_')) {
      const el = request.state.page.elements.find(e => e.fieldName === 'code');
      return el ? el.id : '__none__';
    }
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: submitDecider });
  t.after(async () => {
    await core.close();
    await page.close();
  });

  // 1) setCustomValidity on a filled control must stop with reason: 'validation' (not 'missing-input').
  await page.setContent(`
    <form>
      <label for="code">Coupon</label>
      <input id="code" name="code" required value="EXPIRED-2025" />
      <button type="submit">Submit</button>
    </form>
    <script>
      document.getElementById('code').setCustomValidity('Coupon already redeemed');
    </script>
  `);

  const customErr = await core.run('Click Submit', { settleTimeoutMs: 50 });
  assert.equal(customErr.status, 'stopped');
  assert.equal(customErr.reason, 'validation');
  assert.equal(customErr.blockers?.[0]?.reason, 'validation');
  assert.equal(customErr.blockers?.[0]?.validationMessage, 'Coupon already redeemed');

  // 2) aria-invalid="true" on a novalidate form must stop with reason: 'validation'.
  await page.setContent(`
    <form novalidate>
      <label for="code">Coupon</label>
      <input id="code" name="code" value="BAD" aria-invalid="true" aria-errormessage="msg" />
      <span id="msg">Custom ARIA error</span>
      <button type="submit">Submit</button>
    </form>
  `);

  const ariaErr = await core.run('Click Submit', { settleTimeoutMs: 50 });
  assert.equal(ariaErr.status, 'stopped');
  assert.equal(ariaErr.reason, 'validation');
  assert.equal(ariaErr.blockers?.[0]?.reason, 'validation');
  assert.equal(ariaErr.blockers?.[0]?.errorMessage, 'Custom ARIA error');

  // 3) Empty visible required control with no custom error must stop with reason: 'missing-input'.
  await page.setContent(`
    <form>
      <label for="code">Coupon</label>
      <input id="code" name="code" required />
      <button type="submit">Submit</button>
    </form>
  `);

  const missing = await core.run('Click Submit', { settleTimeoutMs: 50 });
  assert.equal(missing.status, 'stopped');
  assert.equal(missing.reason, 'missing-input');
  assert.equal(missing.blockers?.[0]?.reason, 'missing-value');
});

test('run() succeeds on <form novalidate>, <button formnovalidate>, and single-<form> wizard with hidden step-2 required fields', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());

  const makeClickEngine = buttonName =>
    engine((_q, _req, name) => {
      if (name === 'action') {
        return c => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === buttonName;
      }
      if (name.startsWith('effect_')) return 'commit';
      return '__none__';
    });

  // 1) <form novalidate> with empty required input
  await page.setContent(`
    <form id="f" novalidate>
      <label for="title">Title</label>
      <input id="title" name="title" required />
      <button type="submit">Save Draft</button>
    </form>
    <p id="status">editing</p>
    <script>
      document.getElementById('f').addEventListener('submit', e => {
        e.preventDefault();
        document.getElementById('status').textContent = 'draft-saved';
      });
    </script>
  `);
  const core1 = new JevBrowser({ page, engine: makeClickEngine('Save Draft') });
  t.after(() => core1.close());
  const r1 = await core1.run('Save Draft', {
    settleTimeoutMs: 100,
    until: async p => (await p.locator('#status').textContent()) === 'draft-saved',
  });
  assert.equal(r1.status, 'complete', JSON.stringify(r1));
  assert.equal(r1.reason, 'verified');

  // 2) <button formnovalidate> inside a validating <form> with empty required input
  await page.setContent(`
    <form id="f">
      <label for="title">Title</label>
      <input id="title" name="title" required />
      <button type="submit" formnovalidate>Save Draft</button>
      <button type="submit">Publish</button>
    </form>
    <p id="status">editing</p>
    <script>
      document.getElementById('f').addEventListener('submit', e => {
        e.preventDefault();
        document.getElementById('status').textContent = 'draft-saved';
      });
    </script>
  `);
  const core2 = new JevBrowser({ page, engine: makeClickEngine('Save Draft') });
  t.after(() => core2.close());
  const r2 = await core2.run('Save Draft', {
    settleTimeoutMs: 100,
    until: async p => (await p.locator('#status').textContent()) === 'draft-saved',
  });
  assert.equal(r2.status, 'complete', JSON.stringify(r2));
  assert.equal(r2.reason, 'verified');

  // 3) Single-<form> wizard with hidden step-2 required fields
  await page.setContent(`
    <form id="wizard">
      <div id="step1">
        <label for="name">Full Name</label>
        <input id="name" name="name" required />
        <button id="next" type="button">Continue</button>
      </div>
      <div id="step2" hidden>
        <label for="city">City</label>
        <input id="city" name="city" required />
        <button id="finish" type="submit">Finish</button>
      </div>
    </form>
    <p id="status">step1</p>
    <script>
      document.getElementById('next').addEventListener('click', () => {
        document.getElementById('step1').hidden = true;
        document.getElementById('step2').hidden = false;
        document.getElementById('status').textContent = 'step2';
      });
      document.getElementById('wizard').addEventListener('submit', e => {
        e.preventDefault();
        document.getElementById('status').textContent = 'done';
      });
    </script>
  `);
  const wizardDecider = engine((_q, request, name) => {
    const els = request.state.page.elements;
    if (name.startsWith('bind_')) {
      const unbound = request.state.inputs.filter(i => !i.applied);
      const idx = Number(name.slice('bind_'.length));
      const input = unbound[idx];
      if (input?.path === '/name') return els.find(e => e.fieldName === 'name')?.id ?? '__later__';
      if (input?.path === '/city') return els.find(e => e.fieldName === 'city')?.id ?? '__later__';
      return '__none__';
    }
    if (name.startsWith('stage_input_')) return 'later';
    if (name === 'action') {
      const nextBtn = Object.entries(request.questions.action.criteria).find(
        ([, c]) => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === 'Continue',
      );
      if (nextBtn) return nextBtn[0];
      const finishBtn = Object.entries(request.questions.action.criteria).find(
        ([, c]) => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === 'Finish',
      );
      if (finishBtn) return finishBtn[0];
      return '__none__';
    }
    if (name.startsWith('effect_')) {
      const actionId = name.slice('effect_'.length);
      const act = request.state.actions?.[actionId];
      return act?.target?.name === 'Finish' ? 'commit' : 'commit';
    }
    return '__none__';
  });
  const core3 = new JevBrowser({ page, engine: wizardDecider });
  t.after(() => core3.close());
  const r3 = await core3.run('Fill Full Name, click Continue, fill City, click Finish', {
    values: { name: 'Ada Lovelace', city: 'London' },
    settleTimeoutMs: 150,
    until: async p => (await p.locator('#status').textContent()) === 'done',
  });
  assert.equal(r3.status, 'complete', JSON.stringify(r3));
  assert.equal(r3.reason, 'verified');
});

test('waitForFrameProgress() and run() wake on aria-disabled true->false and aria-invalid transitions', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());

  await page.setContent(`
    <form id="f">
      <label for="username">Username</label>
      <input id="username" name="username" required />
      <button id="submit" type="submit" aria-disabled="true">Submit</button>
    </form>
    <p id="status">pending</p>
    <script>
      const input = document.getElementById('username');
      const btn = document.getElementById('submit');
      input.addEventListener('input', () => {
        setTimeout(() => {
          btn.setAttribute('aria-disabled', 'false');
        }, 120);
      });
      document.getElementById('f').addEventListener('submit', e => {
        e.preventDefault();
        if (btn.getAttribute('aria-disabled') === 'true') return;
        document.getElementById('status').textContent = 'submitted';
      });
    </script>
  `);

  // 1) Direct waitForFrameProgress test on aria-invalid transition
  const cap = await capture(page, { maxElements: 100, maxTexts: 100 });
  t.after(() => cap.dispose());
  setTimeout(() => {
    page.evaluate(() => {
      document.getElementById('username')?.setAttribute('aria-invalid', 'true');
    }).catch(() => undefined);
  }, 60);
  await waitForFrameProgress(page.mainFrame(), cap.changeKeys[0], 2000, new AbortController().signal);
  await page.evaluate(() => {
    document.getElementById('username')?.removeAttribute('aria-invalid');
  });

  // 2) Full run() test: fill Username -> async aria-disabled="true" -> "false" -> wakes and clicks Submit
  const asyncEngine = engine((_q, request, name) => {
    const els = request.state.page.elements;
    if (name.startsWith('bind_')) {
      return els.find(e => e.fieldName === 'username')?.id ?? '__none__';
    }
    if (name === 'action') {
      const submit = Object.entries(request.questions.action.criteria).find(
        ([, c]) => c && typeof c === 'object' && c.kind === 'click' && c.target?.name === 'Submit',
      );
      if (submit) return submit[0];
      return request.questions.action.criteria.__inputs__ ? '__inputs__' : '__none__';
    }
    if (name.startsWith('effect_')) return 'commit';
    return '__none__';
  });
  const core = new JevBrowser({ page, engine: asyncEngine });
  t.after(() => core.close());

  const result = await core.run('Enter username and click Submit', {
    values: { username: 'grace_hopper' },
    settleTimeoutMs: 1500,
    until: async p => (await p.locator('#status').textContent()) === 'submitted',
  });
  assert.equal(result.status, 'complete', JSON.stringify(result));
  assert.equal(result.reason, 'verified');
  assert.equal(await page.locator('#status').textContent(), 'submitted');
});
