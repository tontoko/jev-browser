import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { JevBrowser, gpuLaunchArgs } from '../dist/index.js';
import { createMcpServer } from '../dist/mcp.js';
import { fixtureBrowser } from './helpers.mjs';

async function connectMcp(t, core, options = {}) {
  const server = createMcpServer(core, options);
  const client = new Client({ name: 'browser-lab', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(st);
  await client.connect(ct);
  return { client, tools: (await client.listTools()).tools };
}

test('gpuLaunchArgs returns tuned Chromium flags for auto, hardware, and swiftshader', () => {
  assert.deepEqual(gpuLaunchArgs(undefined), []);
  assert.ok(gpuLaunchArgs('auto').includes('--enable-unsafe-webgpu'));
  assert.ok(gpuLaunchArgs('hardware').includes('--use-angle=vulkan'));
  assert.ok(gpuLaunchArgs('swiftshader').includes('--use-angle=swiftshader'));
});

test('browser_gpu_info and browser_canvas_inspect detect blank vs animated canvas, bottleneck, orbit sweep, and shader errors', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page, gpuInspect: true });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  // Ensure initScript is installed before first document load
  await core.goto('about:blank').catch(() => undefined);
  await page.setContent(`
    <main style="margin:0;padding:0">
      <canvas id="blank" width="200" height="200" style="width:200px;height:200px"></canvas>
      <canvas id="scene" width="320" height="240" style="width:320px;height:240px"></canvas>
      <script>
        const blank = document.getElementById('blank').getContext('2d');
        blank.fillStyle = '#000';
        blank.fillRect(0, 0, 200, 200);

        const c = document.getElementById('scene');
        const ctx = c.getContext('2d');
        let angle = 0;
        let dragOffset = 0;
        c.addEventListener('mousemove', e => { if (e.buttons) dragOffset += e.movementX || 5; });
        function draw() {
          angle += 0.15;
          ctx.fillStyle = '#101820';
          ctx.fillRect(0, 0, c.width, c.height);
          ctx.fillStyle = '#ffd43b';
          const x = 120 + Math.cos(angle) * 40 + (dragOffset % 40);
          ctx.fillRect(x, 80, 70, 70);
          requestAnimationFrame(draw);
        }
        requestAnimationFrame(draw);
      </script>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  // 1. gpu_info
  const gpuRes = await client.callTool({ name: 'browser_gpu_info', arguments: {} });
  assert.notEqual(gpuRes.isError, true);
  assert.equal(typeof gpuRes.structuredContent.webgpu.available, 'boolean');
  assert.equal(typeof gpuRes.structuredContent.webgl2.available, 'boolean');

  // 2. Blank black canvas detection
  const blankRes = await client.callTool({ name: 'browser_canvas_inspect', arguments: { selector: '#blank', motionWindowMs: 150 } });
  assert.notEqual(blankRes.isError, true);
  assert.equal(blankRes.structuredContent.found, true);
  assert.equal(blankRes.structuredContent.visual.status, 'blank_black');

  // 3. Animated canvas + 0.5x bottleneck check + orbit sweep
  const sceneRes = await client.callTool({
    name: 'browser_canvas_inspect',
    arguments: { selector: '#scene', motionWindowMs: 200, checkBottleneck: true, orbitSweep: true },
  });
  assert.notEqual(sceneRes.isError, true);
  assert.equal(sceneRes.structuredContent.visual.status, 'ok');
  const motion = sceneRes.structuredContent.motion;
  // Name the measured values: a headless engine that renders no frames or reads back a stale canvas must say so.
  assert.equal(motion.animated, true, `expected an animated canvas, measured ${JSON.stringify(motion)}`);
  assert.ok(motion.fps > 0, `expected rAF frames during the motion window, measured ${JSON.stringify(motion)}`);
  assert.ok(['gpu_fill_bound', 'cpu_or_draw_bound', 'vsync_capped', 'inconclusive'].includes(sceneRes.structuredContent.bottleneck.verdict));
  assert.equal(sceneRes.structuredContent.orbitSweep.length, 3);
  // Original canvas dimensions must be restored after 0.5x bottleneck probe
  const dims = await page.evaluate(() => ({ w: document.getElementById('scene').width, h: document.getElementById('scene').height }));
  assert.deepEqual(dims, { w: 320, h: 240 });
});

test('browser_canvas_inspect reports motion that is back on its starting pose when the window closes as animated', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  // A triangle wave with the same period as the motion window: the rect sweeps 40px and returns, so a probe that
  // compares only the first and last frame of the window sees a still canvas (the orbit/bounce/pulse blind spot).
  const periodMs = 2000;
  await page.setContent(`
    <canvas width="320" height="240" style="width:320px;height:240px"></canvas>
    <script>
      const c = document.querySelector('canvas');
      const ctx = c.getContext('2d');
      let x = 120;
      globalThis.pose = () => x;
      function draw(now) {
        const phase = (now % ${periodMs}) / ${periodMs};
        x = 120 + 40 * (phase < 0.5 ? phase * 2 : 2 - phase * 2);
        ctx.fillStyle = '#101820';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.fillStyle = '#ffd43b';
        ctx.fillRect(x, 80, 70, 70);
        requestAnimationFrame(draw);
      }
      requestAnimationFrame(draw);
    </script>
  `);
  const { client } = await connectMcp(t, core);
  // Let the loop draw its first frame before reading the pose.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const poseBefore = await page.evaluate(() => globalThis.pose());
  const res = await client.callTool({ name: 'browser_canvas_inspect', arguments: { selector: 'canvas', motionWindowMs: periodMs } });
  assert.notEqual(res.isError, true);
  const poseAfter = await page.evaluate(() => globalThis.pose());
  // The fixture really comes back: a 40px sweep that ends near where it started. The harness reads the pose a few
  // IPC round trips outside the tool's window (0.04px/ms), so allow up to 30% of the sweep for that latency.
  assert.ok(Math.abs(poseAfter - poseBefore) < 12, `expected the sweep to return to its start, ${poseBefore} -> ${poseAfter}`);
  const { animated, changedPixelRatio, fps } = res.structuredContent.motion;
  assert.equal(animated, true, `expected a returning sweep to count as animated, measured ${JSON.stringify(res.structuredContent.motion)}`);
  assert.ok(fps > 0, `expected rAF frames during the motion window, measured ${JSON.stringify(res.structuredContent.motion)}`);
  assert.ok(changedPixelRatio >= 0.04, `expected the swept area to be reported as moved, measured ${JSON.stringify(res.structuredContent.motion)}`);
});

test('browser_design_audit detects overflow/contrast/overlap and browser_preview_css fixes them live without reload', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent(`
    <style>
      body { margin: 0; background: #ffffff; }
      #wide { width: 1200px; height: 40px; background: #eee; }
      #faint { color: #dddddd; background: #ffffff; font-size: 14px; }
    </style>
    <main>
      <div id="wide">Overflowing box</div>
      <p id="faint">Hard to read low-contrast text</p>
    </main>
  `);
  const { client } = await connectMcp(t, core);

  // 1. Audit detects horizontal_overflow and low_contrast
  const before = await client.callTool({ name: 'browser_design_audit', arguments: {} });
  assert.notEqual(before.isError, true);
  assert.equal(before.structuredContent.passed, false);
  const kinds = before.structuredContent.runs[0].issues.map(i => i.kind);
  assert.ok(kinds.includes('horizontal_overflow'));
  assert.ok(kinds.includes('low_contrast'));

  // 2. Apply live CSS preview patch without reload
  const patched = await client.callTool({
    name: 'browser_preview_css',
    arguments: { action: 'apply', id: 'fix1', css: '#wide { width: 100% !important; } #faint { color: #111111 !important; }' },
  });
  assert.notEqual(patched.isError, true);
  assert.equal(patched.structuredContent.status, 'applied');

  // 3. Re-audit passes with 0 errors!
  const after = await client.callTool({ name: 'browser_design_audit', arguments: {} });
  assert.notEqual(after.isError, true);
  assert.equal(after.structuredContent.passed, true);
  assert.equal(after.structuredContent.totalErrors, 0);

  // 4. Multi-viewport x colorScheme matrix sweep restores original viewport
  const matrix = await client.callTool({
    name: 'browser_design_audit',
    arguments: { viewports: ['mobile', 'desktop'], colorSchemes: ['light', 'dark'] },
  });
  assert.notEqual(matrix.isError, true);
  assert.equal(matrix.structuredContent.runs.length, 4);
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });

  // 5. Clear preview CSS patch
  const cleared = await client.callTool({ name: 'browser_preview_css', arguments: { action: 'clear', id: 'fix1' } });
  assert.equal(cleared.structuredContent.activeCount, 0);
});

test('browser_perf_audit measures vitals, FPS, mobile throttling, and compares against previous baseline', async t => {
  const browser = await fixtureBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  const core = new JevBrowser({ page });
  t.after(async () => { await core.close(); await context.close(); await browser.close(); });
  await page.setContent('<main><h1>Perf Page</h1><p>Hello world</p></main>');
  const { client } = await connectMcp(t, core);

  const first = await client.callTool({ name: 'browser_perf_audit', arguments: { sampleFpsMs: 150, throttle: 'mobile' } });
  assert.notEqual(first.isError, true);
  assert.equal(first.structuredContent.throttle, 'mobile');
  assert.ok(first.structuredContent.animation.fps > 0);
  assert.equal(first.structuredContent.diff, undefined);

  const second = await client.callTool({ name: 'browser_perf_audit', arguments: { sampleFpsMs: 150, compareBaseline: true } });
  assert.notEqual(second.isError, true);
  assert.ok(second.structuredContent.diff);
  assert.ok(['improved', 'regressed', 'mixed', 'unchanged'].includes(second.structuredContent.diff.verdict));
});
