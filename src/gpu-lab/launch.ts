export type GpuMode = 'auto' | 'hardware' | 'swiftshader';

/**
 * Returns Chromium launch arguments tuned for WebGL / WebGPU rendering in headless or CI environments.
 */
export function gpuLaunchArgs(mode: GpuMode | undefined): string[] {
  if (!mode) return [];
  if (mode === 'swiftshader') {
    return [
      '--enable-unsafe-webgpu',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
    ];
  }
  if (mode === 'hardware') {
    return [
      '--enable-unsafe-webgpu',
      '--enable-features=Vulkan',
      '--use-angle=vulkan',
      '--ignore-gpu-blocklist',
    ];
  }
  // auto: enable WebGPU + allow GPU or software fallback without failing in headless containers
  return [
    '--enable-unsafe-webgpu',
    '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist',
  ];
}

/**
 * Lightweight page initScript that instruments WebGL and WebGPU shader compilation,
 * draw calls, and uncaptured GPU errors without modifying application source code.
 */
export const GPU_INSPECT_INIT_SCRIPT = `(() => {
  if (globalThis.__jevGpuHookV1) return;
  const state = {
    webglDrawCalls: 0,
    webglErrors: [],
    shaderErrors: [],
    webgpuErrors: [],
    webgpuDrawCalls: 0,
    shaderSources: [],
    contextLostCount: 0,
  };
  globalThis.__jevGpuHookV1 = state;
  const pushBounded = (arr, item, max = 30) => {
    arr.push(item);
    if (arr.length > max) arr.shift();
  };
  const extractLines = (source, lineNo) => {
    if (typeof source !== 'string') return undefined;
    const lines = source.split('\\n');
    const center = Math.max(1, Number(lineNo) || 1);
    const start = Math.max(0, center - 4);
    const end = Math.min(lines.length, center + 4);
    return lines.slice(start, end).map((l, i) => \`\${start + i + 1}: \${l}\`).join('\\n');
  };

  // Hook WebGL & WebGL2
  const patchWebGL = (Proto) => {
    if (!Proto || Proto.__jevPatched) return;
    Proto.__jevPatched = true;
    const sources = new WeakMap();
    const origShaderSource = Proto.shaderSource;
    if (typeof origShaderSource === 'function') {
      Proto.shaderSource = function(shader, source) {
        if (shader && typeof source === 'string') sources.set(shader, source);
        return origShaderSource.call(this, shader, source);
      };
    }
    const origCompile = Proto.compileShader;
    if (typeof origCompile === 'function') {
      Proto.compileShader = function(shader) {
        const res = origCompile.call(this, shader);
        try {
          if (!this.getShaderParameter(shader, this.COMPILE_STATUS)) {
            const log = String(this.getShaderInfoLog(shader) || '');
            const lineMatch = log.match(/ERROR:\\s*\\d+:(\\d+)/i);
            const src = sources.get(shader);
            pushBounded(state.shaderErrors, {
              api: 'webgl',
              message: log.slice(0, 500),
              line: lineMatch ? Number(lineMatch[1]) : undefined,
              snippet: src ? extractLines(src, lineMatch ? Number(lineMatch[1]) : 1) : undefined,
            });
          }
        } catch {}
        return res;
      };
    }
    for (const fnName of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
      const orig = Proto[fnName];
      if (typeof orig === 'function') {
        Proto[fnName] = function(...args) {
          state.webglDrawCalls++;
          return orig.apply(this, args);
        };
      }
    }
  };
  if (typeof WebGLRenderingContext !== 'undefined') patchWebGL(WebGLRenderingContext.prototype);
  if (typeof WebGL2RenderingContext !== 'undefined') patchWebGL(WebGL2RenderingContext.prototype);

  // Track webglcontextlost on any canvas
  window.addEventListener('webglcontextlost', () => { state.contextLostCount++; }, true);

  // Hook WebGPU (navigator.gpu.requestAdapter -> requestDevice)
  if (typeof navigator !== 'undefined' && navigator.gpu && typeof navigator.gpu.requestAdapter === 'function') {
    const origRequestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = async function(...args) {
      const adapter = await origRequestAdapter(...args);
      if (adapter && typeof adapter.requestDevice === 'function' && !adapter.__jevPatched) {
        adapter.__jevPatched = true;
        const origRequestDevice = adapter.requestDevice.bind(adapter);
        adapter.requestDevice = async function(...dArgs) {
          const device = await origRequestDevice(...dArgs);
          if (device && !device.__jevPatched) {
            device.__jevPatched = true;
            if (typeof device.addEventListener === 'function') {
              device.addEventListener('uncapturederror', (ev) => {
                pushBounded(state.webgpuErrors, {
                  type: ev?.error?.constructor?.name || 'GPUError',
                  message: String(ev?.error?.message || ev?.message || 'Unknown WebGPU error').slice(0, 500),
                });
              });
            }
            if (typeof device.createShaderModule === 'function') {
              const origCreate = device.createShaderModule.bind(device);
              device.createShaderModule = function(desc) {
                const mod = origCreate(desc);
                const code = desc && typeof desc.code === 'string' ? desc.code : '';
                if (mod && typeof mod.getCompilationInfo === 'function') {
                  void mod.getCompilationInfo().then(info => {
                    for (const msg of (info?.messages || [])) {
                      if (msg.type === 'error') {
                        pushBounded(state.shaderErrors, {
                          api: 'webgpu',
                          message: String(msg.message || '').slice(0, 500),
                          line: msg.lineNum,
                          snippet: extractLines(code, msg.lineNum),
                        });
                      }
                    }
                  }).catch(() => undefined);
                }
                return mod;
              };
            }
          }
          return device;
        };
      }
      return adapter;
    };
  }
})();`;
