import type { Page } from 'playwright-core';
import { publicURL } from '../observation.js';

export interface CanvasInspectOptions {
  selector?: string;
  motionWindowMs?: number;
  checkBottleneck?: boolean;
  orbitSweep?: boolean;
}

export interface CanvasInspectResult {
  url: string;
  found: boolean;
  canvasCount: number;
  canvas?: {
    width: number;
    height: number;
    cssWidth: number;
    cssHeight: number;
    dpr: number;
    contextType: string;
  };
  visual?: {
    status: 'ok' | 'blank_black' | 'blank_white' | 'blank_solid' | 'unreadable';
    nonUniformRatio: number;
    meanLuminance: number;
    centerCoverage: number;
    dominantColor: string;
  };
  motion?: {
    animated: boolean;
    /** Fraction of the probe that changed between at least one pair of consecutive frames in the window. */
    changedPixelRatio: number;
    fps: number;
    p95FrameMs: number;
  };
  bottleneck?: {
    verdict: 'gpu_fill_bound' | 'cpu_or_draw_bound' | 'vsync_capped' | 'inconclusive';
    baselineFps: number;
    halfResFps: number;
    speedupRatio: number;
  };
  telemetry: {
    hookInstalled: boolean;
    webglDrawCalls: number;
    contextLostCount: number;
    shaderErrors: unknown[];
    webgpuErrors: unknown[];
  };
  orbitSweep?: Array<{ angle: string; nonUniformRatio: number; meanLuminance: number; changedFromPrevious: number }>;
}

/**
 * Inspects a Canvas / Three.js / WebGL / WebGPU scene:
 * - Detects blank/black/white canvases & center subject coverage
 * - Measures real rAF FPS and motion on every consecutive frame pair of the window, so an orbit, bounce or
 *   pulse that is back on its starting pose when the window closes still counts as animated
 * - Optionally scales canvas resolution to 0.5x to distinguish GPU fill-rate bound vs CPU/draw-call bound
 * - Optionally runs an OrbitControls multi-angle sweep
 * - Reports shader compilation errors (with GLSL/WGSL line snippets), draw calls, and WebGPU errors
 */
export async function inspectCanvas(page: Page, options: CanvasInspectOptions = {}): Promise<CanvasInspectResult> {
  const selector = options.selector?.trim() || undefined;
  const motionWindowMs = Math.min(Math.max(options.motionWindowMs ?? 350, 100), 2000);

  // One rAF loop measures FPS and probes the canvas on every frame. `seed` is the probe taken just before the
  // window, so motion between it and the first frame counts too. The canvas is read on each frame rather than
  // only at both ends of the window because periodic motion returns to its starting pose.
  const measureMotion = async (durationMs: number, seed: number[] | null) => {
    return page.evaluate(async ({ ms, sel, seed }) => {
      const canvases = Array.from(document.querySelectorAll('canvas'));
      const target = sel
        ? document.querySelector<HTMLCanvasElement>(sel)
        : canvases.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0] ?? null;
      const probe = document.createElement('canvas');
      probe.width = 32;
      probe.height = 32;
      const ctx = probe.getContext('2d', { willReadFrequently: true });
      const moved = new Uint8Array(32 * 32);
      let previous: ArrayLike<number> | null = seed;
      const sample = () => {
        if (!target || !ctx) return;
        try {
          ctx.clearRect(0, 0, 32, 32);
          ctx.drawImage(target, 0, 0, 32, 32);
          const data = ctx.getImageData(0, 0, 32, 32).data;
          const current: number[] = [];
          for (let i = 0; i < moved.length; i++) {
            const o = i * 4;
            const lum = Math.round(0.2126 * data[o]! + 0.7152 * data[o + 1]! + 0.0722 * data[o + 2]!);
            if (previous && Math.abs(previous[i]! - lum) > 5) moved[i] = 1;
            current.push(lum);
          }
          previous = current;
        } catch { /* unreadable canvas */ }
      };
      const deltas: number[] = [];
      let last = performance.now();
      const end = last + ms;
      await new Promise<void>(resolve => {
        const tick = (now: number) => {
          deltas.push(now - last);
          last = now;
          sample();
          if (now >= end) { resolve(); return; }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      if (!deltas.length) return { fps: 0, p95FrameMs: 0, changedPixelRatio: 0 };
      const sorted = [...deltas].sort((a, b) => a - b);
      const mean = deltas.reduce((s, v) => s + v, 0) / deltas.length;
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? mean;
      let changed = 0;
      for (const flag of moved) changed += flag;
      return {
        fps: mean > 0 ? Math.round((1000 / mean) * 10) / 10 : 0,
        p95FrameMs: Math.round(p95 * 100) / 100,
        changedPixelRatio: Math.round((changed / moved.length) * 1000) / 1000,
      };
    }, { ms: durationMs, sel: selector, seed });
  };

  const sampleCanvas = async () => page.evaluate((sel) => {
    const canvases = Array.from(document.querySelectorAll('canvas'));
    const target = sel
      ? document.querySelector<HTMLCanvasElement>(sel)
      : canvases.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0] ?? null;
    const hook = (globalThis as unknown as { __jevGpuHookV1?: CanvasInspectResult['telemetry'] }).__jevGpuHookV1;
    const telemetry = {
      hookInstalled: Boolean(hook),
      webglDrawCalls: hook?.webglDrawCalls ?? 0,
      contextLostCount: hook?.contextLostCount ?? 0,
      shaderErrors: hook?.shaderErrors ?? [],
      webgpuErrors: hook?.webgpuErrors ?? [],
    };
    if (!target || !(target instanceof HTMLCanvasElement)) {
      return { found: false as const, canvasCount: canvases.length, telemetry };
    }
    const rect = target.getBoundingClientRect();
    let contextType = 'unknown';
    try {
      if (target.getContext('webgl2')) contextType = 'webgl2';
      else if (target.getContext('webgl')) contextType = 'webgl';
      else if (target.getContext('webgpu')) contextType = 'webgpu';
      else if (target.getContext('2d')) contextType = '2d';
    } catch { /* context already locked to another type */ }

    // Downsample into 32x32 2D canvas for fast deterministic pixel statistics
    const probe = document.createElement('canvas');
    probe.width = 32;
    probe.height = 32;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    let pixels: number[] | null = null;
    let visual: CanvasInspectResult['visual'];
    try {
      if (ctx) {
        ctx.drawImage(target, 0, 0, 32, 32);
        const data = ctx.getImageData(0, 0, 32, 32).data;
        const total = 32 * 32;
        const r0 = data[0]!, g0 = data[1]!, b0 = data[2]!;
        let diffFromFirst = 0;
        let lumSum = 0;
        let centerDiff = 0;
        let centerCount = 0;
        pixels = [];
        for (let y = 0; y < 32; y++) {
          for (let x = 0; x < 32; x++) {
            const i = (y * 32 + x) * 4;
            const r = data[i]!, g = data[i + 1]!, b = data[i + 2]!;
            const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            lumSum += lum;
            pixels.push(Math.round(lum));
            const isDiff = Math.abs(r - r0) + Math.abs(g - g0) + Math.abs(b - b0) > 12;
            if (isDiff) diffFromFirst++;
            if (x >= 8 && x < 24 && y >= 8 && y < 24) {
              centerCount++;
              if (isDiff) centerDiff++;
            }
          }
        }
        const nonUniformRatio = Math.round((diffFromFirst / total) * 1000) / 1000;
        const meanLuminance = Math.round((lumSum / total) * 10) / 10;
        const centerCoverage = centerCount ? Math.round((centerDiff / centerCount) * 1000) / 1000 : 0;
        const status = nonUniformRatio < 0.01
          ? (meanLuminance < 8 ? 'blank_black' : meanLuminance > 247 ? 'blank_white' : 'blank_solid')
          : 'ok';
        visual = {
          status,
          nonUniformRatio,
          meanLuminance,
          centerCoverage,
          dominantColor: `rgb(${r0},${g0},${b0})`,
        };
      }
    } catch {
      visual = { status: 'unreadable', nonUniformRatio: 0, meanLuminance: 0, centerCoverage: 0, dominantColor: 'unknown' };
    }
    return {
      found: true as const,
      canvasCount: canvases.length,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      canvas: {
        width: target.width,
        height: target.height,
        cssWidth: Math.round(rect.width),
        cssHeight: Math.round(rect.height),
        dpr: window.devicePixelRatio || 1,
        contextType,
      },
      visual,
      pixels,
      telemetry,
    };
  }, selector);

  const first = await sampleCanvas();
  if (!first.found) {
    return { url: publicURL(page.url()), found: false, canvasCount: first.canvasCount, telemetry: first.telemetry };
  }

  const perf = await measureMotion(motionWindowMs, first.pixels);
  const second = await sampleCanvas();
  const changedPixelRatio = perf.changedPixelRatio;

  // Optional CPU-bound vs GPU-fill-bound bottleneck test via temporary 0.5x canvas resolution scaling
  let bottleneck: CanvasInspectResult['bottleneck'];
  if (options.checkBottleneck) {
    const origSize = { width: first.canvas.width, height: first.canvas.height };
    try {
      await page.evaluate(({ sel, w, h }) => {
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const target = sel
          ? document.querySelector<HTMLCanvasElement>(sel)
          : canvases.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0] ?? null;
        if (target && w >= 64 && h >= 64) {
          target.width = Math.max(32, Math.floor(w / 2));
          target.height = Math.max(32, Math.floor(h / 2));
        }
      }, { sel: selector, w: origSize.width, h: origSize.height });
      // Same per-frame probe as the baseline so both FPS numbers carry the same overhead.
      const halfPerf = await measureMotion(Math.min(motionWindowMs, 300), null);
      const speedupRatio = perf.fps > 0 ? Math.round((halfPerf.fps / perf.fps) * 100) / 100 : 1;
      const verdict = perf.fps >= 55 && halfPerf.fps >= 55
        ? 'vsync_capped'
        : speedupRatio >= 1.25
          ? 'gpu_fill_bound'
          : perf.fps > 0
            ? 'cpu_or_draw_bound'
            : 'inconclusive';
      bottleneck = { verdict, baselineFps: perf.fps, halfResFps: halfPerf.fps, speedupRatio };
    } finally {
      await page.evaluate(({ sel, w, h }) => {
        const canvases = Array.from(document.querySelectorAll('canvas'));
        const target = sel
          ? document.querySelector<HTMLCanvasElement>(sel)
          : canvases.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight))[0] ?? null;
        if (target) { target.width = w; target.height = h; }
      }, { sel: selector, w: origSize.width, h: origSize.height }).catch(() => undefined);
    }
  }

  // Optional OrbitControls multi-angle sweep
  let orbitSweep: CanvasInspectResult['orbitSweep'];
  if (options.orbitSweep && first.rect.width >= 40 && first.rect.height >= 40) {
    orbitSweep = [];
    const cx = first.rect.x + first.rect.width / 2;
    const cy = first.rect.y + first.rect.height / 2;
    const dx = Math.min(140, first.rect.width * 0.3);
    const dy = Math.min(100, first.rect.height * 0.25);
    const moves: Array<[string, number, number]> = [
      ['right', dx, 0],
      ['up', 0, -dy],
      ['left', -dx, 0],
    ];
    let prevPixels = second.pixels;
    for (const [angle, mx, my] of moves) {
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + mx, cy + my, { steps: 6 });
      await page.mouse.up();
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      const snap = await sampleCanvas();
      let delta = 0;
      if (prevPixels && snap.found && snap.pixels && prevPixels.length === snap.pixels.length) {
        let diff = 0;
        for (let i = 0; i < prevPixels.length; i++) if (Math.abs(prevPixels[i]! - snap.pixels[i]!) > 5) diff++;
        delta = Math.round((diff / prevPixels.length) * 1000) / 1000;
        prevPixels = snap.pixels;
      }
      if (snap.found && snap.visual) {
        orbitSweep.push({
          angle,
          nonUniformRatio: snap.visual.nonUniformRatio,
          meanLuminance: snap.visual.meanLuminance,
          changedFromPrevious: delta,
        });
      }
    }
  }

  return {
    url: publicURL(page.url()),
    found: true,
    canvasCount: second.canvasCount,
    canvas: second.found ? second.canvas : first.canvas,
    visual: second.found ? second.visual : first.visual,
    motion: {
      animated: changedPixelRatio > 0.005,
      changedPixelRatio,
      fps: perf.fps,
      p95FrameMs: perf.p95FrameMs,
    },
    ...(bottleneck ? { bottleneck } : {}),
    telemetry: second.telemetry,
    ...(orbitSweep ? { orbitSweep } : {}),
  };
}
