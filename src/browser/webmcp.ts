import type { Page } from 'playwright-core';
import { BrowserError, sanitizePublicUrl } from '../errors.js';
import { redactString } from '../redact.js';
import type { WebMcpRequest, WebMcpResult, WebMcpToolAnnotations, WebMcpToolInfo } from '../types.js';

export interface WebMcpLimits {
  readonly maxTools: number;
  readonly maxDepth: number;
  readonly maxStringChars: number;
  readonly maxArrayItems: number;
  readonly maxObjectKeys: number;
  readonly maxBytes: number;
  readonly maxErrorChars: number;
}

export const WEBMCP_LIMITS: Readonly<WebMcpLimits> = Object.freeze({
  maxTools: 100,
  maxDepth: 8,
  maxStringChars: 4_096,
  maxArrayItems: 100,
  maxObjectKeys: 100,
  maxBytes: 64 * 1024,
  maxErrorChars: 200,
});

type WebMcpPageEnvelope =
  | { ok: true; action: 'list'; supported: false; tools: []; truncated: false }
  | { ok: true; action: 'list'; supported: true; tools: WebMcpToolInfo[]; truncated: boolean }
  | { ok: true; action: 'call'; supported: true; result: unknown; truncated: boolean }
  | {
      ok: false;
      action: 'list' | 'call';
      kind: 'unsupported' | 'missing_method' | 'tool_error' | 'list_error';
      errorName?: string;
      message: string;
    };

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
const utf8Encoder = new TextEncoder();

/** Collapse whitespace, strip URL credentials/query/fragment, redact known secret tokens, and cap length. */
export function sanitizeWebMcpText(input: string, maxChars: number = WEBMCP_LIMITS.maxErrorChars): string {
  const singleLine = input.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const stripped = redactString(singleLine.replace(URL_RE, value => sanitizePublicUrl(value, '[URL]')));
  if (stripped.length <= maxChars) return stripped;
  const cut = Math.max(1, maxChars - 1);
  const safeCut = cut > 0 && stripped.charCodeAt(cut - 1) >= 0xd800 && stripped.charCodeAt(cut - 1) <= 0xdbff ? cut - 1 : cut;
  return `${stripped.slice(0, safeCut)}…`;
}

/**
 * Bound and safely serialize an arbitrary untrusted JS value into a JSON-safe value within fixed limits.
 * Handles circular references, BigInt, functions, symbols, non-finite numbers, throwing getters, and UTF-8 byte budgets.
 */
export function boundWebMcpValue(
  value: unknown,
  limits: WebMcpLimits = WEBMCP_LIMITS,
): { value: unknown; truncated: boolean } {
  let remainingBytes = limits.maxBytes;
  let truncated = false;
  const ancestors = new Set<object>();
  const jsonBytes = (text: string): number => utf8Encoder.encode(JSON.stringify(text)).length;
  const safeSlice = (text: string, idx: number): string => {
    const cut = idx > 0 && text.charCodeAt(idx - 1) >= 0xd800 && text.charCodeAt(idx - 1) <= 0xdbff ? idx - 1 : idx;
    return text.slice(0, Math.max(0, cut));
  };
  const capString = (raw: string, maxChars: number): string => {
    let text = raw;
    let trimmed = false;
    if (text.length > maxChars) {
      text = `${safeSlice(text, maxChars - 1)}…`;
      trimmed = true;
    }
    const fullBytes = jsonBytes(text);
    if (fullBytes <= remainingBytes) {
      remainingBytes -= fullBytes;
      if (trimmed) truncated = true;
      return text;
    }
    truncated = true;
    const budget = Math.max(0, remainingBytes);
    if (budget <= 5) { remainingBytes = 0; return ''; }
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (jsonBytes(`${safeSlice(text, mid)}…`) <= budget) lo = mid;
      else hi = mid - 1;
    }
    const bounded = `${safeSlice(text, lo)}…`;
    remainingBytes = Math.max(0, remainingBytes - jsonBytes(bounded));
    return bounded;
  };
  const charge = (bytes: number): boolean => {
    if (remainingBytes < bytes) { truncated = true; remainingBytes = 0; return false; }
    remainingBytes -= bytes;
    return true;
  };
  const serialize = (val: unknown, depth: number): unknown => {
    if (val === null) { charge(4); return null; }
    const kind = typeof val;
    if (kind === 'undefined') return undefined;
    if (kind === 'boolean') { charge(val ? 4 : 5); return val; }
    if (kind === 'number') {
      if (!Number.isFinite(val)) { charge(4); return null; }
      charge(String(val).length);
      return val;
    }
    if (kind === 'bigint') return capString((val as bigint).toString(), limits.maxStringChars);
    if (kind === 'string') return capString(val as string, limits.maxStringChars);
    if (kind === 'function') { truncated = true; return capString('[Function]', 32); }
    if (kind === 'symbol') { truncated = true; return capString('[Symbol]', 32); }
    if (kind !== 'object') return null;

    const obj = val as object;
    if (ancestors.has(obj)) { truncated = true; return capString('[Circular]', 32); }
    if (depth >= limits.maxDepth) { truncated = true; return capString('[MaxDepth]', 32); }
    try {
      if (obj instanceof Date) {
        const ms = obj.getTime();
        if (!Number.isFinite(ms)) { charge(4); return null; }
        return capString(obj.toISOString(), 64);
      }
      if (obj instanceof RegExp) return capString(String(obj), limits.maxStringChars);
      if (obj instanceof Error) {
        if (!charge(21)) return null;
        return {
          name: capString(typeof obj.name === 'string' ? obj.name : 'Error', 128),
          message: capString(typeof obj.message === 'string' ? obj.message : '', limits.maxStringChars),
        };
      }
    } catch {
      truncated = true;
      return capString('[Unreadable]', 32);
    }

    ancestors.add(obj);
    try {
      if (Array.isArray(obj)) {
        if (!charge(2)) return [];
        const out: unknown[] = [];
        const limit = Math.min(obj.length, limits.maxArrayItems);
        if (obj.length > limits.maxArrayItems) truncated = true;
        for (let i = 0; i < limit; i++) {
          if (remainingBytes <= 0 || (i > 0 && !charge(1))) { truncated = true; break; }
          let item: unknown;
          try { item = obj[i]; } catch { truncated = true; out.push(capString('[Unreadable]', 32)); continue; }
          const ser = serialize(item, depth + 1);
          out.push(ser === undefined ? null : ser);
        }
        return out;
      }
      let keys: string[];
      try { keys = Object.keys(obj); } catch { truncated = true; return capString('[Unreadable]', 32); }
      if (!charge(2)) return {};
      const out: Record<string, unknown> = {};
      const limit = Math.min(keys.length, limits.maxObjectKeys);
      if (keys.length > limits.maxObjectKeys) truncated = true;
      let written = 0;
      for (let i = 0; i < limit; i++) {
        if (remainingBytes <= 0) { truncated = true; break; }
        const key = keys[i]!;
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        let entry: unknown;
        try { entry = (obj as Record<string, unknown>)[key]; } catch {
          truncated = true;
          if (!charge(jsonBytes(key) + (written > 0 ? 2 : 1))) break;
          out[key] = capString('[Unreadable]', 32);
          written++;
          continue;
        }
        if (entry === undefined) continue;
        if (!charge(jsonBytes(key) + (written > 0 ? 2 : 1))) break;
        const ser = serialize(entry, depth + 1);
        if (ser !== undefined) { out[key] = ser; written++; }
      }
      return out;
    } finally {
      ancestors.delete(obj);
    }
  };
  const result = serialize(value, 0);
  return { value: result === undefined ? null : result, truncated };
}

async function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) { void promise.catch(() => undefined); throw signal.reason; }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { void promise.catch(() => undefined); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function buildWebMcpFailureError(
  action: 'list' | 'call',
  kind: 'unsupported' | 'missing_method' | 'tool_error' | 'list_error',
  rawMessage: string,
  toolName?: string,
  rawErrorName?: string,
): BrowserError {
  const safeTool = toolName !== undefined ? sanitizeWebMcpText(toolName, 120) : undefined;
  const safeMessage = sanitizeWebMcpText(rawMessage || 'Unknown WebMCP page error.', WEBMCP_LIMITS.maxErrorChars);
  const safeErrorName = rawErrorName ? sanitizeWebMcpText(rawErrorName, 64) : undefined;
  const message =
    kind === 'unsupported'
      ? `WebMCP is not supported on this page${safeTool ? ` (cannot call ${safeTool})` : ''}.`
      : kind === 'missing_method'
        ? `WebMCP page context does not expose callTool or executeTool${safeTool ? ` (cannot call ${safeTool})` : ''}.`
        : action === 'list'
          ? `WebMCP tool discovery failed: ${safeMessage}`
          : `WebMCP tool ${safeTool ?? 'unknown'} failed: ${safeMessage}`;
  const error = new BrowserError('OPERATION_FAILED', message, { retryable: false });
  error.details = {
    action,
    ...(safeTool !== undefined ? { tool: safeTool } : {}),
    kind,
    ...(safeErrorName ? { errorName: safeErrorName } : {}),
    message: safeMessage,
  };
  return error;
}

export async function executeWebMcp(page: Page, request: WebMcpRequest, signal?: AbortSignal): Promise<WebMcpResult> {
  if (request.action === 'call' && !request.name?.trim()) {
    throw new BrowserError('INVALID_ARGUMENT', 'webmcp call requires a tool name.');
  }
  signal?.throwIfAborted();

  const envelope = await raceWithSignal(
    page.evaluate(
      async ({ action, name, args, lim }): Promise<WebMcpPageEnvelope> => {
        const encoder = new TextEncoder();
        const jsonBytes = (text: string): number => encoder.encode(JSON.stringify(text)).length;
        const safeSlice = (text: string, idx: number): string => {
          const cut = idx > 0 && text.charCodeAt(idx - 1) >= 0xd800 && text.charCodeAt(idx - 1) <= 0xdbff ? idx - 1 : idx;
          return text.slice(0, Math.max(0, cut));
        };
        const safeError = (err: unknown): { errorName?: string; message: string } => {
          let errorName: string | undefined;
          let message = 'Unknown error';
          try {
            if (err && typeof err === 'object') {
              try {
                const n = (err as { name?: unknown }).name;
                if (typeof n === 'string' && n.trim()) errorName = n.slice(0, 64);
              } catch { /* ignore throwing getter */ }
              try {
                const m = (err as { message?: unknown }).message;
                message = typeof m === 'string' && m.trim() ? m.slice(0, 512) : String(err).slice(0, 512);
              } catch { message = 'Unreadable error object'; }
            } else if (typeof err === 'bigint') {
              message = err.toString().slice(0, 512);
            } else if (err !== undefined && err !== null) {
              message = String(err).slice(0, 512);
            }
          } catch { message = 'Unreadable error'; }
          return { ...(errorName ? { errorName } : {}), message };
        };

        let remainingBytes = lim.maxBytes;
        let truncated = false;
        const ancestors = new Set<object>();
        const capString = (rawStr: string, maxChars: number): string => {
          let text = rawStr;
          let trimmed = false;
          if (text.length > maxChars) { text = `${safeSlice(text, maxChars - 1)}…`; trimmed = true; }
          const fullBytes = jsonBytes(text);
          if (fullBytes <= remainingBytes) {
            remainingBytes -= fullBytes;
            if (trimmed) truncated = true;
            return text;
          }
          truncated = true;
          const budget = Math.max(0, remainingBytes);
          if (budget <= 5) { remainingBytes = 0; return ''; }
          let lo = 0;
          let hi = text.length;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (jsonBytes(`${safeSlice(text, mid)}…`) <= budget) lo = mid;
            else hi = mid - 1;
          }
          const bounded = `${safeSlice(text, lo)}…`;
          remainingBytes = Math.max(0, remainingBytes - jsonBytes(bounded));
          return bounded;
        };
        const charge = (bytes: number): boolean => {
          if (remainingBytes < bytes) { truncated = true; remainingBytes = 0; return false; }
          remainingBytes -= bytes;
          return true;
        };
        const serialize = (val: unknown, depth: number): unknown => {
          if (val === null) { charge(4); return null; }
          const kind = typeof val;
          if (kind === 'undefined') return undefined;
          if (kind === 'boolean') { charge(val ? 4 : 5); return val; }
          if (kind === 'number') {
            if (!Number.isFinite(val)) { charge(4); return null; }
            charge(String(val).length);
            return val;
          }
          if (kind === 'bigint') return capString((val as bigint).toString(), lim.maxStringChars);
          if (kind === 'string') return capString(val as string, lim.maxStringChars);
          if (kind === 'function') { truncated = true; return capString('[Function]', 32); }
          if (kind === 'symbol') { truncated = true; return capString('[Symbol]', 32); }
          if (kind !== 'object') return null;
          const obj = val as object;
          if (ancestors.has(obj)) { truncated = true; return capString('[Circular]', 32); }
          if (depth >= lim.maxDepth) { truncated = true; return capString('[MaxDepth]', 32); }
          try {
            if (obj instanceof Date) {
              const ms = obj.getTime();
              if (!Number.isFinite(ms)) { charge(4); return null; }
              return capString(obj.toISOString(), 64);
            }
            if (obj instanceof RegExp) return capString(String(obj), lim.maxStringChars);
            if (obj instanceof Error) {
              if (!charge(21)) return null;
              return {
                name: capString(typeof obj.name === 'string' ? obj.name : 'Error', 128),
                message: capString(typeof obj.message === 'string' ? obj.message : '', lim.maxStringChars),
              };
            }
          } catch { truncated = true; return capString('[Unreadable]', 32); }
          ancestors.add(obj);
          try {
            if (Array.isArray(obj)) {
              if (!charge(2)) return [];
              const out: unknown[] = [];
              const limit = Math.min(obj.length, lim.maxArrayItems);
              if (obj.length > lim.maxArrayItems) truncated = true;
              for (let i = 0; i < limit; i++) {
                if (remainingBytes <= 0 || (i > 0 && !charge(1))) { truncated = true; break; }
                let item: unknown;
                try { item = obj[i]; } catch { truncated = true; out.push(capString('[Unreadable]', 32)); continue; }
                const ser = serialize(item, depth + 1);
                out.push(ser === undefined ? null : ser);
              }
              return out;
            }
            let keys: string[];
            try { keys = Object.keys(obj); } catch { truncated = true; return capString('[Unreadable]', 32); }
            if (!charge(2)) return {};
            const out: Record<string, unknown> = {};
            const limit = Math.min(keys.length, lim.maxObjectKeys);
            if (keys.length > lim.maxObjectKeys) truncated = true;
            let written = 0;
            for (let i = 0; i < limit; i++) {
              if (remainingBytes <= 0) { truncated = true; break; }
              const key = keys[i]!;
              if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
              let entry: unknown;
              try { entry = (obj as Record<string, unknown>)[key]; } catch {
                truncated = true;
                if (!charge(jsonBytes(key) + (written > 0 ? 2 : 1))) break;
                out[key] = capString('[Unreadable]', 32);
                written++;
                continue;
              }
              if (entry === undefined) continue;
              if (!charge(jsonBytes(key) + (written > 0 ? 2 : 1))) break;
              const ser = serialize(entry, depth + 1);
              if (ser !== undefined) { out[key] = ser; written++; }
            }
            return out;
          } finally { ancestors.delete(obj); }
        };

        let mc: Record<string, unknown> | undefined;
        try { mc = (navigator as unknown as { modelContext?: Record<string, unknown> }).modelContext; }
        catch (err) { return { ok: false, action, kind: action === 'list' ? 'list_error' : 'tool_error', ...safeError(err) }; }

        if (action === 'list') {
          if (!mc || typeof mc !== 'object') return { ok: true, action: 'list', supported: false, tools: [], truncated: false };
          try {
            const raw =
              typeof mc.listTools === 'function' ? await (mc.listTools as () => Promise<unknown>)()
              : typeof mc.getTools === 'function' ? await (mc.getTools as () => Promise<unknown>)()
              : Array.isArray(mc.tools) ? mc.tools : [];
            const list = Array.isArray(raw) ? raw
              : raw && typeof raw === 'object' && 'tools' in raw && Array.isArray((raw as { tools: unknown[] }).tools)
                ? (raw as { tools: unknown[] }).tools : [];
            const tools: WebMcpToolInfo[] = [];
            charge(2);
            for (const rawItem of list) {
              if (tools.length >= lim.maxTools || remainingBytes <= 16) { truncated = true; break; }
              if (!rawItem || typeof rawItem !== 'object') continue;
              const item = rawItem as Record<string, unknown>;
              let rawName: unknown;
              try { rawName = item.name; } catch { truncated = true; continue; }
              if (typeof rawName !== 'string' || !rawName) continue;
              if (!charge(tools.length > 0 ? 12 : 11)) break;
              const tool: WebMcpToolInfo = { name: capString(rawName, 256) };
              try { if (typeof item.title === 'string' && remainingBytes > 12) { charge(9); tool.title = capString(item.title, 256); } } catch { truncated = true; }
              try { if (typeof item.description === 'string' && remainingBytes > 16) { charge(15); tool.description = capString(item.description, lim.maxStringChars); } } catch { truncated = true; }
              try {
                const rawAnn = item.annotations;
                if (rawAnn && typeof rawAnn === 'object' && !Array.isArray(rawAnn) && remainingBytes > 24) {
                  const annObj = rawAnn as Record<string, unknown>;
                  const annotations: WebMcpToolAnnotations = {};
                  let hasAnn = false;
                  for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
                    try { const v = annObj[key]; if (typeof v === 'boolean') { annotations[key] = v; hasAnn = true; } } catch { truncated = true; }
                  }
                  if (hasAnn && charge(encoder.encode(JSON.stringify(annotations)).length + 15)) tool.annotations = annotations;
                }
              } catch { truncated = true; }
              try {
                if (item.inputSchema !== undefined && remainingBytes > 20) {
                  charge(15);
                  const schema = serialize(item.inputSchema, 0);
                  if (schema !== undefined) tool.inputSchema = schema;
                } else if (item.inputSchema !== undefined) { truncated = true; }
              } catch { truncated = true; }
              tools.push(tool);
            }
            return { ok: true, action: 'list', supported: true, tools, truncated };
          } catch (err) { return { ok: false, action: 'list', kind: 'list_error', ...safeError(err) }; }
        }

        if (!mc || typeof mc !== 'object') {
          return { ok: false, action: 'call', kind: 'unsupported', message: 'navigator.modelContext is not available on this page.' };
        }
        let fn: ((n: string, a: unknown) => Promise<unknown>) | null = null;
        try {
          fn = typeof mc.callTool === 'function' ? (mc.callTool as (n: string, a: unknown) => Promise<unknown>)
            : typeof mc.executeTool === 'function' ? (mc.executeTool as (n: string, a: unknown) => Promise<unknown>) : null;
        } catch (err) { return { ok: false, action: 'call', kind: 'tool_error', ...safeError(err) }; }
        if (!fn) {
          return { ok: false, action: 'call', kind: 'missing_method', message: 'navigator.modelContext does not expose callTool or executeTool.' };
        }
        let output: unknown;
        try { output = await fn.call(mc, name ?? '', args); }
        catch (err) { return { ok: false, action: 'call', kind: 'tool_error', ...safeError(err) }; }
        const serialized = serialize(output ?? null, 0);
        return { ok: true, action: 'call', supported: true, result: serialized === undefined ? null : serialized, truncated };
      },
      { action: request.action, name: request.name, args: request.args ?? {}, lim: { ...WEBMCP_LIMITS } },
    ),
    signal,
  );

  if (!envelope.ok) {
    throw buildWebMcpFailureError(envelope.action, envelope.kind, envelope.message, request.name, envelope.errorName);
  }
  if (envelope.action === 'list') {
    if (!envelope.supported) return { supported: false, untrusted: true, tools: [] };
    return { supported: true, untrusted: true, tools: envelope.tools, ...(envelope.truncated ? { truncated: true } : {}) };
  }
  const bounded = boundWebMcpValue(envelope.result, WEBMCP_LIMITS);
  const truncated = envelope.truncated || bounded.truncated;
  return { supported: true, untrusted: true, result: bounded.value, ...(truncated ? { truncated: true } : {}) };
}
