import type { Frame, Page } from 'playwright-core';
import { BrowserError } from '../errors.js';
import { publicURL } from '../observation.js';
import type { WebMcpRequest, WebMcpResult, WebMcpToolAnnotations, WebMcpToolInfo } from '../types.js';

const MAX_ANNOTATION_TITLE_LENGTH = 200;

interface RawFrameTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: unknown;
}

interface RawFrameInspection {
  supported: boolean;
  hasDirectInvoker: boolean;
  tools: RawFrameTool[];
}

export function sanitizeWebMcpAnnotations(raw: unknown): WebMcpToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const out: WebMcpToolAnnotations = {};
  if (Object.hasOwn(record, 'readOnlyHint') && typeof record.readOnlyHint === 'boolean') {
    out.readOnlyHint = record.readOnlyHint;
  }
  if (Object.hasOwn(record, 'destructiveHint') && typeof record.destructiveHint === 'boolean') {
    out.destructiveHint = record.destructiveHint;
  }
  if (Object.hasOwn(record, 'idempotentHint') && typeof record.idempotentHint === 'boolean') {
    out.idempotentHint = record.idempotentHint;
  }
  if (Object.hasOwn(record, 'openWorldHint') && typeof record.openWorldHint === 'boolean') {
    out.openWorldHint = record.openWorldHint;
  }
  if (Object.hasOwn(record, 'title') && typeof record.title === 'string') {
    const trimmed = record.title.trim();
    if (trimmed.length > 0) {
      out.title = trimmed.slice(0, MAX_ANNOTATION_TITLE_LENGTH);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeInputSchema(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return raw;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : raw;
  } catch {
    return raw;
  }
}

function resolveFrameIndex(frames: Frame[], frameIndex: number): Frame {
  if (!Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex >= frames.length) {
    throw new BrowserError(
      'INVALID_ARGUMENT',
      `Frame index ${frameIndex} is out of bounds (available: 0..${Math.max(0, frames.length - 1)}).`,
    );
  }
  return frames[frameIndex]!;
}

async function inspectFrameTools(frame: Frame): Promise<RawFrameInspection | null> {
  if (frame.isDetached()) return null;
  try {
    return await frame.evaluate(async () => {
      const nav = navigator as unknown as {
        modelContext?: Record<string, unknown>;
        modelContextTesting?: Record<string, unknown>;
      };
      const mc = nav.modelContext && typeof nav.modelContext === 'object' ? nav.modelContext : null;
      const mct = nav.modelContextTesting && typeof nav.modelContextTesting === 'object' ? nav.modelContextTesting : null;
      if (!mc && !mct) {
        return { supported: false, hasDirectInvoker: false, tools: [] as RawFrameTool[] };
      }

      const readSurfaceTools = async (surface: Record<string, unknown> | null): Promise<unknown[]> => {
        if (!surface) return [];
        try {
          const raw =
            typeof surface.listTools === 'function'
              ? await (surface.listTools as () => Promise<unknown>)()
              : typeof surface.getTools === 'function'
                ? await (surface.getTools as () => Promise<unknown>)()
                : Array.isArray(surface.tools)
                  ? surface.tools
                  : [];
          if (Array.isArray(raw)) return raw;
          if (raw && typeof raw === 'object' && 'tools' in raw && Array.isArray((raw as { tools: unknown[] }).tools)) {
            return (raw as { tools: unknown[] }).tools;
          }
        } catch {
          return [];
        }
        return [];
      };

      const extractRawAnnotations = (raw: unknown): Record<string, unknown> | undefined => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const src = raw as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint', 'title']) {
          if (Object.hasOwn(src, key)) {
            const value = src[key];
            if (typeof value === 'boolean' || typeof value === 'string') {
              out[key] = value;
            }
          }
        }
        return Object.keys(out).length > 0 ? out : undefined;
      };

      const seen = new Set<string>();
      const tools: RawFrameTool[] = [];
      const append = (items: unknown[]) => {
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec.name !== 'string' || rec.name.length === 0 || seen.has(rec.name)) continue;
          seen.add(rec.name);
          const annotations = extractRawAnnotations(rec.annotations);
          tools.push({
            name: rec.name,
            ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
            ...(rec.inputSchema !== undefined ? { inputSchema: rec.inputSchema } : {}),
            ...(annotations ? { annotations } : {}),
          });
        }
      };

      // navigator.modelContext takes precedence over navigator.modelContextTesting per frame.
      append(await readSurfaceTools(mc));
      append(await readSurfaceTools(mct));

      const hasDirectInvoker = Boolean(
        (mc && (typeof mc.callTool === 'function' || typeof mc.executeTool === 'function')) ||
          (mct && typeof mct.executeTool === 'function'),
      );
      return { supported: true, hasDirectInvoker, tools };
    });
  } catch {
    return null;
  }
}

function toPublicTools(rawTools: RawFrameTool[], frameIndex: number, frameUrl: string): WebMcpToolInfo[] {
  return rawTools.map(item => {
    const annotations = sanitizeWebMcpAnnotations(item.annotations);
    return {
      name: item.name,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      ...(item.inputSchema !== undefined ? { inputSchema: normalizeInputSchema(item.inputSchema) } : {}),
      ...(annotations ? { annotations } : {}),
      frame: frameIndex,
      frameUrl,
    };
  });
}

async function invokeToolInFrame(
  frame: Frame,
  name: string,
  args: Record<string, unknown>,
): Promise<{ supported: boolean; result: unknown }> {
  return frame.evaluate(
    async ({ toolName, toolArgs }) => {
      const nav = navigator as unknown as {
        modelContext?: Record<string, unknown>;
        modelContextTesting?: Record<string, unknown>;
      };
      const mc = nav.modelContext && typeof nav.modelContext === 'object' ? nav.modelContext : null;
      const mct = nav.modelContextTesting && typeof nav.modelContextTesting === 'object' ? nav.modelContextTesting : null;
      if (!mc && !mct) return { supported: false as const, result: null };

      const readSurfaceTools = async (surface: Record<string, unknown> | null): Promise<Record<string, unknown>[]> => {
        if (!surface) return [];
        const raw =
          typeof surface.listTools === 'function'
            ? await (surface.listTools as () => Promise<unknown>)()
            : typeof surface.getTools === 'function'
              ? await (surface.getTools as () => Promise<unknown>)()
              : Array.isArray(surface.tools)
                ? surface.tools
                : [];
        const list = Array.isArray(raw)
          ? raw
          : raw && typeof raw === 'object' && 'tools' in raw && Array.isArray((raw as { tools: unknown[] }).tools)
            ? (raw as { tools: unknown[] }).tools
            : [];
        return list.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
      };

      const hasListing = (surface: Record<string, unknown> | null): boolean =>
        Boolean(surface && (typeof surface.listTools === 'function' || typeof surface.getTools === 'function' || Array.isArray(surface.tools)));

      let mcTools: Record<string, unknown>[] | null = null;
      const getMcTools = async (): Promise<Record<string, unknown>[]> => {
        if (mcTools === null) {
          try {
            mcTools = await readSurfaceTools(mc);
          } catch {
            mcTools = [];
          }
        }
        return mcTools;
      };

      const shouldTryMcDirect = async (): Promise<boolean> => {
        if (!mc) return false;
        if (!mct || !hasListing(mc)) return true;
        const listed = await getMcTools();
        return listed.some(item => item.name === toolName);
      };

      // 1. modelContext.callTool
      if (mc && typeof mc.callTool === 'function' && (await shouldTryMcDirect())) {
        const output = await (mc.callTool as (n: string, a: unknown) => Promise<unknown>).call(mc, toolName, toolArgs);
        return { supported: true as const, result: output ?? null };
      }

      // 2. modelContext.executeTool
      if (mc && typeof mc.executeTool === 'function' && (await shouldTryMcDirect())) {
        const output = await (mc.executeTool as (n: string, a: unknown) => Promise<unknown>).call(mc, toolName, toolArgs);
        return { supported: true as const, result: output ?? null };
      }

      // 3. Matching per-tool execute(args) callback on discovered modelContext tools
      if (mc) {
        const listed = await getMcTools();
        const match = listed.find(item => item.name === toolName && typeof item.execute === 'function');
        if (match) {
          const output = await (match.execute as (a: unknown) => Promise<unknown>).call(match, toolArgs);
          return { supported: true as const, result: output ?? null };
        }
      }

      // 4. modelContextTesting.executeTool (JSON-stringified args first, TypeError-only fallback to object args)
      if (mct && typeof mct.executeTool === 'function') {
        const execFn = mct.executeTool as (n: string, a: unknown) => Promise<unknown>;
        const jsonArgs = JSON.stringify(toolArgs);
        try {
          const output = await execFn.call(mct, toolName, jsonArgs);
          return { supported: true as const, result: output ?? null };
        } catch (error) {
          const isTypeError = error instanceof TypeError || (error instanceof Error && error.name === 'TypeError');
          if (!isTypeError) throw error;
          const output = await execFn.call(mct, toolName, toolArgs);
          return { supported: true as const, result: output ?? null };
        }
      }

      throw new Error(`No invocable WebMCP handler found for tool "${toolName}".`);
    },
    { toolName: name, toolArgs: args },
  );
}

export async function executeWebMcp(page: Page, request: WebMcpRequest): Promise<WebMcpResult> {
  const frames = page.frames();

  if (request.action === 'list') {
    if (request.frame !== undefined) {
      const targetFrame = resolveFrameIndex(frames, request.frame);
      const inspected = await inspectFrameTools(targetFrame);
      if (!inspected) return { supported: false, tools: [], untrusted: true };
      const frameUrl = publicURL(targetFrame.url());
      return {
        supported: inspected.supported,
        tools: toPublicTools(inspected.tools, request.frame, frameUrl),
        untrusted: true,
      };
    }

    let supported = false;
    const tools: WebMcpToolInfo[] = [];
    for (let index = 0; index < frames.length; index++) {
      const frame = frames[index]!;
      const inspected = await inspectFrameTools(frame);
      if (!inspected) continue;
      if (inspected.supported) supported = true;
      if (inspected.tools.length > 0) {
        tools.push(...toPublicTools(inspected.tools, index, publicURL(frame.url())));
      }
    }
    return { supported, tools, untrusted: true };
  }

  if (!request.name) {
    throw new BrowserError('INVALID_ARGUMENT', 'webmcp call requires a tool name.');
  }

  const args = request.args ?? {};

  if (request.frame !== undefined) {
    const targetFrame = resolveFrameIndex(frames, request.frame);
    const res = await invokeToolInFrame(targetFrame, request.name, args);
    return { ...res, untrusted: true };
  }

  let anySupported = false;
  const matchingFrames: number[] = [];
  const directInvokerFrames: number[] = [];

  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index]!;
    const inspected = await inspectFrameTools(frame);
    if (!inspected) continue;
    if (inspected.supported) anySupported = true;
    if (inspected.tools.some(tool => tool.name === request.name)) {
      matchingFrames.push(index);
    }
    if (inspected.hasDirectInvoker) {
      directInvokerFrames.push(index);
    }
  }

  if (matchingFrames.includes(0)) {
    const res = await invokeToolInFrame(frames[0]!, request.name, args);
    return { ...res, untrusted: true };
  }

  if (matchingFrames.length === 1) {
    const res = await invokeToolInFrame(frames[matchingFrames[0]!]!, request.name, args);
    return { ...res, untrusted: true };
  }

  if (matchingFrames.length > 1) {
    throw new BrowserError(
      'INVALID_ARGUMENT',
      `Multiple frames (${matchingFrames.join(', ')}) expose WebMCP tool "${request.name}". Specify frame explicitly.`,
    );
  }

  if (!anySupported) {
    return { supported: false, result: null, untrusted: true };
  }

  if (directInvokerFrames.includes(0)) {
    const res = await invokeToolInFrame(frames[0]!, request.name, args);
    return { ...res, untrusted: true };
  }

  if (directInvokerFrames.length === 1) {
    const res = await invokeToolInFrame(frames[directInvokerFrames[0]!]!, request.name, args);
    return { ...res, untrusted: true };
  }

  throw new BrowserError('OPERATION_FAILED', `WebMCP tool "${request.name}" was not found in any accessible frame.`);
}
