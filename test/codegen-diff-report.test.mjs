import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JevBrowser,
  exportPlaywrightCode,
  diffSnapshots,
  renderRunReportHtml,
  writeRunReport,
  matchSemanticElement,
} from '../dist/index.js';
import { fixtureBrowser } from './helpers.mjs';

let browser;
test.before(async () => { browser = await fixtureBrowser(); });
test.after(async () => { await browser.close(); });

test('exportPlaywrightCode ejects a semantic trajectory into clean Playwright Test code', () => {
  const record = {
    version: 1,
    key: 'abcdef0123456789',
    instruction: 'Create lesson booking',
    startRoute: 'http://127.0.0.1:<port>/lessons/new',
    recordedAt: '2026-12-01T00:00:00Z',
    steps: [
      { route: 'http://127.0.0.1:<port>/lessons/new', kind: 'fill', valueKey: '/lesson/date', locator: { frame: 0, role: 'textbox', name: 'Lesson date', tag: 'input', inputType: 'date', fieldName: 'date' } },
      { route: 'http://127.0.0.1:<port>/lessons/new', kind: 'select', option: { label: 'Pro annual', value: 'pro' }, locator: { frame: 0, role: 'combobox', name: 'Plan', tag: 'select', fieldName: 'plan' } },
      { route: 'http://127.0.0.1:<port>/lessons/new', kind: 'click', locator: { frame: 0, role: 'button', name: 'Save booking', tag: 'button' } },
    ],
  };

  const code = exportPlaywrightCode(record);
  assert.match(code, /import \{ test \} from '@playwright\/test';/);
  assert.match(code, /getByRole\("textbox", \{ name: "Lesson date", exact: true \}\)\.fill\(String\(values\.lesson\.date\)\)/);
  assert.match(code, /getByRole\("combobox", \{ name: "Plan", exact: true \}\)\.selectOption\(\{ label: "Pro annual" \}\)/);
  assert.match(code, /getByRole\("button", \{ name: "Save booking", exact: true \}\)\.click\(\)/);
});

test('diffSnapshots and browser.snapshotDiff return only added/changed/removed elements and texts', async t => {
  const page = await browser.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await page.close(); });

  await page.setContent('<button id="a">Start</button><p id="msg">Idle</p>');
  const d1 = await core.snapshotDiff();
  assert.equal(d1.summary.addedElements, 1);

  await page.evaluate(() => {
    document.getElementById('msg').textContent = 'Running';
    const b = document.createElement('button');
    b.textContent = 'Cancel';
    document.body.appendChild(b);
  });
  const d2 = await core.snapshotDiff();
  assert.equal(d2.summary.addedElements, 1);
  assert.equal(d2.addedElements[0].name, 'Cancel');
  assert.equal(d2.addedTexts.some(x => x.text === 'Running'), true);
  assert.equal(d2.removedTexts.some(x => x.text === 'Idle'), true);

  // Pure function check
  const snapA = { id: '1', url: 'https://a', title: 'A', elements: [], texts: [], truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 } };
  const snapB = { ...snapA, id: '2', url: 'https://b' };
  assert.equal(diffSnapshots(snapA, snapB).urlChanged, true);
});

test('matchSemanticElement tolerates dynamic numeric counters in button labels when unique', () => {
  const snap = {
    id: '1', url: 'https://example.com', title: 'Cart',
    elements: [
      { id: 'e0_0', frame: 0, role: 'button', name: 'Save (7 items)', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false },
      { id: 'e0_1', frame: 0, role: 'button', name: 'Cancel', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false },
    ],
    texts: [], truncated: false, truncatedElements: false, truncatedTexts: false, scroll: { y: 0, maxY: 0, height: 600 },
  };
  const matched = matchSemanticElement(snap, { frame: 0, role: 'button', name: 'Save (3 items)', tag: 'button' });
  assert.equal(matched?.id, 'e0_0');
});

test('renderRunReportHtml and writeRunReport generate escaped self-contained HTML reports', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }));
  const outPath = join(dir, 'report.html');

  const fakeResult = {
    status: 'complete',
    reason: 'verified',
    steps: [{
      status: 'executed',
      url: 'https://example.com/booking',
      plan: { id: 'p1', snapshotId: 's1', confidence: 0.96, decision: { model: 'trajectory-replay' }, action: { kind: 'click', target: { id: 'e0', frame: 0, role: 'button', name: 'Save <script>alert(1)</script>', context: '', tag: 'button', inputType: '', disabled: false, readOnly: false, fillable: false } } },
    }],
    usage: { requests: 0, questions: 0, serialDecisionDepth: 0, inputTokens: 0, outputTokens: 0, providerMs: 0 },
    replay: { hit: true, replayedSteps: 1, repairedSteps: 0, fallbackSteps: 0, key: 'abc' },
    timings: { totalMs: 42, observationMs: 0, providerMs: 0, actionMs: 42, waitMs: 0, replayMs: 42 },
  };
  const meta = { instruction: 'Save booking', generatedAt: '2026-12-01T00:00:00Z' };
  const html = renderRunReportHtml(fakeResult, meta);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'HTML report must escape untrusted text');
  assert.match(html, /Zero-LLM Replay/);
  writeRunReport(fakeResult, outPath, meta);
  assert.equal(readFileSync(outPath, 'utf8'), html);
});

test('CLI `skills get` prints the bundled SKILL.md directly from the package', () => {
  const out = execFileSync(process.execPath, ['dist/cli.js', 'skills', 'get'], { encoding: 'utf8' });
  assert.match(out, /# Jev Browser/);
  assert.match(out, /Fast CI & Hybrid 4-Tier Workflow/);
});
