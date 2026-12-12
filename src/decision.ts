import { z } from 'zod';
import { BrowserError } from './errors.js';
import { createNoRedirectFetch, isLoopbackHost, validateEndpointURL } from './url-policy.js';

export type DecisionJson = null | boolean | number | string | DecisionJson[] | { [key: string]: DecisionJson };
export type DecisionState = string | { [key: string]: DecisionJson } | DecisionJson[];
export interface DecisionChoiceQuestion {
  type: 'choice';
  instructions?: DecisionState | null;
  criteria: Record<string, DecisionState | null>;
}
export type DecisionFetch = (input: string, init?: RequestInit) => Promise<Response>;
export interface DecisionUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface DecisionRequest {
  state: DecisionState;
  questions: Record<string, DecisionChoiceQuestion>;
}
export interface DecisionResult {
  answers: Record<string, { choice: string; confidence: number }>;
  model?: string;
  models?: string[];
  usage?: DecisionUsage;
  elapsedMs?: number;
}
/** A small test seam, not a model router. Production uses JevDecisionEngine. */
export interface DecisionEngine {
  decide(request: DecisionRequest, options?: { signal?: AbortSignal; maxRetries?: number }): Promise<DecisionResult>;
}
export interface JevOptions {
  /** Decision provider: 'jev' (System One / Workers AI Clef) or 'openai' (OpenAI-compatible Chat Completions). */
  provider?: 'jev' | 'openai';
  apiKey?: string;
  baseURL?: string;
  model?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetch?: DecisionFetch;
}
const choiceAnswer = z.object({ choice: z.string(), confidence: z.number().min(0).max(1) });
const wireResult = z.object({
  answers: z.record(z.string(), choiceAnswer),
  model: z.string(),
  usage: z.object({
    input_tokens: z.number().int().nonnegative().nullable(),
    output_tokens: z.number().int().nonnegative().nullable(),
  }),
});
/** The whole-request budget shared by every decision call, measured on the wire form. */
export const DECISION_REQUEST_BYTES = 128 * 1024;
const omitMainFrame = (value: DecisionJson): void => {
  if (Array.isArray(value)) { for (const item of value) omitMainFrame(item); return; }
  if (typeof value !== 'object' || value === null) return;
  if (value.frame === 0) delete value.frame;
  for (const child of Object.values(value)) omitMainFrame(child);
};
/**
 * The form sent to Jev: `frame: 0` (the main frame) is omitted, and nothing else changes.
 * Every other field, value and key order stays exactly as built, because the model is sensitive to request shape.
 */
export function wireDecisionRequest(request: DecisionRequest): DecisionRequest {
  const copy = JSON.parse(JSON.stringify(request)) as { state: DecisionJson; questions: Record<string, { criteria?: DecisionJson }> };
  omitMainFrame(copy.state);
  for (const question of Object.values(copy.questions)) if (question.criteria !== undefined) omitMainFrame(question.criteria);
  return copy as unknown as DecisionRequest;
}
export const decisionRequestBytes = (request: DecisionRequest): number => Buffer.byteLength(JSON.stringify(wireDecisionRequest(request)));
const hostedOrigin = 'https://api.typesafe.ai';
/**
 * A Cloudflare Workers AI run URL for a System One model, e.g.
 * `https://api.cloudflare.com/client/v4/accounts/<account>/ai/run/@cf/cloudflare/clef-flash`. Clef follows the
 * System One API, but the run URL replaces the SDK's `/v1/systemone` path, the `model` field must be the model's
 * short name, and the v4 envelope wraps the System One answer in `result`.
 */
const workersAiRun = /^\/client\/v4\/accounts\/[^/]+\/ai\/run\/@cf\/[^/]+\/([^/]+)$/;
export const workersAiModel = (url: URL): string | undefined =>
  url.protocol === 'https:' && url.hostname === 'api.cloudflare.com' ? workersAiRun.exec(url.pathname)?.[1] : undefined;
/** Sends the SDK's System One request to a Workers AI run URL and hands the SDK the unwrapped `result`. */
export const workersAiFetch = (runUrl: string, model: string, inner: DecisionFetch = globalThis.fetch): DecisionFetch => {
  const safeFetch = createNoRedirectFetch(inner as typeof globalThis.fetch);
  return (async (_input: unknown, init?: RequestInit) => {
    if (typeof init?.body !== 'string') {
      throw new BrowserError('PROVIDER_ERROR', 'Workers AI request body must be an uncompressed JSON string.');
    }
    const body = JSON.parse(init.body) as Record<string, unknown>;
    const response = await safeFetch(runUrl, { ...init, body: JSON.stringify({ ...body, model }) });
    const text = await response.text();
    let envelope: unknown;
    try { envelope = JSON.parse(text); } catch { envelope = undefined; }
    const record = typeof envelope === 'object' && envelope !== null ? (envelope as { success?: unknown; result?: unknown }) : undefined;
    const headers = { 'content-type': 'application/json' };
    // A v4 error keeps its HTTP status; `success: false` on a 200 is a provider error, not an answer.
    if (!response.ok || !record || record.success === false || record.result === undefined)
      return new Response(text, { status: response.ok ? 502 : response.status, headers });
    return new Response(JSON.stringify(record.result), { status: 200, headers });
  }) as DecisionFetch;
};
/** Empty or whitespace-only settings are unset, matching `.env` files that leave a key blank. */
export const setting = (value: string | undefined) => value?.trim() || undefined;
export const loopback = isLoopbackHost;

/** Hosted Jev answers an over-long request with HTTP 400 `{"detail":{"error_type":"max_tokens_exceeded"}}`. */
const tokenLimitRejection = (error: unknown): boolean => {
  const body = typeof error === 'object' && error !== null && 'body' in error ? error.body : undefined;
  const detail = typeof body === 'object' && body !== null && 'detail' in body ? body.detail : undefined;
  return typeof detail === 'object' && detail !== null && 'error_type' in detail && detail.error_type === 'max_tokens_exceeded';
};

interface TypeSafeClientLike {
  systemOne(input: DecisionRequest, options?: { signal?: AbortSignal; retry?: { maxRetries?: number } }): Promise<unknown>;
}
export class JevDecisionEngine implements DecisionEngine {
  readonly #clientConfig: {
    apiKey: string;
    baseURL: string;
    defaultModel?: string;
    defaultHeaders?: Record<string, string>;
    timeout: number;
    retry: { maxRetries: number };
    logLevel: 'off';
    compression: false;
    fetch?: DecisionFetch;
  };
  #clientPromise?: Promise<TypeSafeClientLike>;
  constructor(options: JevOptions = {}) {
    const rawBase = setting(options.baseURL) ?? setting(process.env.JEV_BASE_URL) ?? hostedOrigin;
    const url = validateEndpointURL(rawBase, { label: 'decision', allowPlaintextHttp: true });
    // Hosted keys from the environment stay with hosted Jev; another endpoint needs apiKey or JEV_ENDPOINT_API_KEY, else a keyless placeholder.
    const hosted = url.origin === hostedOrigin;
    const workersModel = workersAiModel(url);
    const apiKey = setting(options.apiKey) ?? (hosted ? setting(process.env.JEV_API_KEY) ?? setting(process.env.TYPESAFE_API_KEY) : setting(process.env.JEV_ENDPOINT_API_KEY));
    if (hosted && !apiKey) throw new BrowserError('CONFIG', 'Hosted Jev needs apiKey, JEV_API_KEY or TYPESAFE_API_KEY. A custom System One baseURL or JEV_BASE_URL needs no hosted key.');
    if (workersModel && !apiKey)
      throw new BrowserError('CONFIG', 'A Workers AI run URL needs a Cloudflare API token in apiKey or JEV_ENDPOINT_API_KEY.');
    const defaultHeaders: Record<string, string> = {};
    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        if (typeof value === 'string') defaultHeaders[key] = value;
      }
    }
    const hasCustomHeaders = Object.keys(defaultHeaders).length > 0;
    if (apiKey || hasCustomHeaders) {
      validateEndpointURL(url.href, {
        label: 'decision',
        insecureMessage: 'Credentials and custom headers are sent only over HTTPS or to a loopback endpoint. Use an https:// decision baseURL.',
      });
    }
    const safeFetch = createNoRedirectFetch(options.fetch as typeof globalThis.fetch | undefined);
    this.#clientConfig = {
      apiKey: apiKey ?? 'local',
      // Always explicit, so the SDK's own TYPESAFE_BASE_URL cannot redirect a hosted key.
      baseURL: workersModel ? url.origin : url.href,
      defaultModel: workersModel ?? setting(options.model) ?? setting(process.env.JEV_MODEL),
      ...(hasCustomHeaders ? { defaultHeaders } : {}),
      timeout: options.timeoutMs ?? 15_000,
      retry: { maxRetries: 0 },
      logLevel: 'off',
      compression: false,
      fetch: (workersModel ? workersAiFetch(url.href, workersModel, safeFetch as DecisionFetch) : safeFetch) as DecisionFetch,
    };
  }
  async decide(request: DecisionRequest, options: { signal?: AbortSignal; maxRetries?: number } = {}): Promise<DecisionResult> {
    options.signal?.throwIfAborted();
    const start = performance.now();
    let raw: unknown;
    try {
      const client = await (this.#clientPromise ??= import('@typesafe-ai/sdk').then(
        ({ TypeSafeClient }) => new TypeSafeClient(this.#clientConfig) as unknown as TypeSafeClientLike,
        error => { throw new BrowserError('CONFIG', 'JevDecisionEngine requires @typesafe-ai/sdk (npm install @typesafe-ai/sdk) or switch to provider: "openai".', { cause: error }); },
      ));
      raw = await client.systemOne(wireDecisionRequest(request), { signal: options.signal, retry: { maxRetries: options.maxRetries ?? 0 } });
    } catch (error) {
      if (options.signal?.aborted) throw new BrowserError('CANCELLED', 'Jev decision cancelled.', { cause: error });
      const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
      // Hosted Jev limits input tokens, not bytes, so a request under DECISION_REQUEST_BYTES can still be too large.
      if (status === 400 && tokenLimitRejection(error))
        throw new BrowserError('OBSERVATION_LIMIT', 'The decision request exceeds the Jev input token limit; no browser action was retried. Narrow scope or exclude, or lower maxElements/maxTexts/maxCandidates.', { cause: error });
      // Transport failures, 408, 429 and 5xx may succeed unchanged; the core clears this once a browser effect started.
      throw new BrowserError('PROVIDER_ERROR', `Jev request failed${status === undefined ? '' : ` (HTTP ${status})`}; no browser action was retried.`, { cause: error, retryable: status === undefined || status === 408 || status === 429 || status >= 500 });
    }
    const parsed = wireResult.safeParse(raw);
    if (!parsed.success) throw new BrowserError('INVALID_DECISION', 'Jev returned an invalid decision envelope.');
    for (const [id, question] of Object.entries(request.questions)) {
      const answer = parsed.data.answers[id];
      if (!answer || !Object.hasOwn(question.criteria, answer.choice))
        throw new BrowserError('INVALID_DECISION', 'Jev selected an unknown candidate or omitted an answer.');
    }
    return {
      answers: parsed.data.answers,
      model: parsed.data.model,
      usage: {
        input_tokens: parsed.data.usage.input_tokens ?? 0,
        output_tokens: parsed.data.usage.output_tokens ?? 0,
      },
      elapsedMs: performance.now() - start,
    };
  }
}
