import type { Page } from 'playwright-core';
import { publicURL } from '../observation.js';

export interface GpuInfoResult {
  url: string;
  webgpu: {
    available: boolean;
    adapter?: {
      vendor?: string;
      architecture?: string;
      device?: string;
      description?: string;
      isFallbackAdapter?: boolean;
      features: string[];
      limits: Record<string, number>;
    };
  };
  webgl2: {
    available: boolean;
    vendor?: string;
    renderer?: string;
    isSoftware?: boolean;
    maxTextureSize?: number;
  };
  storage: {
    usageBytes?: number;
    quotaBytes?: number;
    usagePercent?: number;
    cacheNames: string[];
    opfsSupported: boolean;
  };
}

/** Inspects WebGPU / WebGL2 capabilities, adapter limits, shader-f16 support, and Cache/OPFS storage quota. */
export async function inspectGpuInfo(page: Page): Promise<GpuInfoResult> {
  const info = await page.evaluate(async () => {
    // 1. WebGPU probe
    const webgpu: GpuInfoResult['webgpu'] = { available: false };
    try {
      const gpu = (navigator as unknown as { gpu?: { requestAdapter: () => Promise<Record<string, unknown> | null> } }).gpu;
      if (gpu && typeof gpu.requestAdapter === 'function') {
        const adapter = await gpu.requestAdapter();
        if (adapter) {
          webgpu.available = true;
          const adapterInfo = (adapter.info as Record<string, unknown> | undefined) ?? {};
          const rawLimits = (adapter.limits as Record<string, unknown> | undefined) ?? {};
          const limitKeys = [
            'maxTextureDimension2D',
            'maxBufferSize',
            'maxStorageBufferBindingSize',
            'maxComputeWorkgroupStorageSize',
            'maxComputeInvocationsPerWorkgroup',
          ];
          const limits: Record<string, number> = {};
          for (const k of limitKeys) {
            if (typeof rawLimits[k] === 'number') limits[k] = rawLimits[k] as number;
          }
          const features = adapter.features && typeof (adapter.features as Iterable<string>)[Symbol.iterator] === 'function'
            ? Array.from(adapter.features as Iterable<string>).sort()
            : [];
          webgpu.adapter = {
            vendor: typeof adapterInfo.vendor === 'string' ? adapterInfo.vendor : undefined,
            architecture: typeof adapterInfo.architecture === 'string' ? adapterInfo.architecture : undefined,
            device: typeof adapterInfo.device === 'string' ? adapterInfo.device : undefined,
            description: typeof adapterInfo.description === 'string' ? adapterInfo.description : undefined,
            isFallbackAdapter: typeof adapter.isFallbackAdapter === 'boolean' ? adapter.isFallbackAdapter : undefined,
            features,
            limits,
          };
        }
      }
    } catch { /* WebGPU unavailable */ }

    // 2. WebGL2 probe
    const webgl2: GpuInfoResult['webgl2'] = { available: false };
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      if (gl) {
        webgl2.available = true;
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        const vendor = String(dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR));
        const renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
        webgl2.vendor = vendor;
        webgl2.renderer = renderer;
        webgl2.isSoftware = /swiftshader|llvmpipe|softpipe|software/i.test(renderer);
        webgl2.maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE));
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    } catch { /* WebGL2 unavailable */ }

    // 3. Storage & Cache API (useful for WebLLM / Transformers.js / 3D asset caches)
    const storage: GpuInfoResult['storage'] = { cacheNames: [], opfsSupported: false };
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        storage.usageBytes = est.usage;
        storage.quotaBytes = est.quota;
        if (est.usage !== undefined && est.quota) {
          storage.usagePercent = Math.round((est.usage / est.quota) * 10000) / 100;
        }
      }
      storage.opfsSupported = typeof navigator.storage?.getDirectory === 'function';
      if (typeof caches !== 'undefined' && typeof caches.keys === 'function') {
        storage.cacheNames = await caches.keys();
      }
    } catch { /* storage estimate unavailable in opaque origins */ }

    return { webgpu, webgl2, storage };
  });
  return { url: publicURL(page.url()), ...info };
}
