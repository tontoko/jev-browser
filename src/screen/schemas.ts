import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BrowserError } from '../errors.js';
import type { BrowserLaunchOptions } from '../types.js';

const required = (message: string) => ({ error: (issue: { input?: unknown }) => issue.input === undefined ? message : undefined });
export const captureSchema = z.object({ frames: z.number().int().min(1).max(10), intervalMs: z.number().int().min(20).max(1000) }).strict();
const capture = captureSchema.optional();
const observationId = z.string(required('Required for this action. Use the observationId from the latest screen result.')).min(1);
const observed = { observationId, capture };
const coordinate = () => z.number(required('Required for this action, in viewport image pixels.')).finite();
const point = { x: coordinate(), y: coordinate() };
const navigationKeys = ['Enter','Tab','Escape','Backspace','Delete','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown','Space'] as const;
const editKeys = [
  ...navigationKeys, 'Shift+Tab',
  ...['Shift','Control','Meta','ControlOrMeta','Control+Shift','Meta+Shift','ControlOrMeta+Shift'].flatMap(modifier =>
    ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].map(key => modifier+'+'+key)),
  ...['Control','Meta','ControlOrMeta'].flatMap(modifier => ['a','A','z','Z','y','Y','Shift+z','Shift+Z'].map(key => modifier+'+'+key)),
];
const key = z.enum(editKeys, { error: 'Required for press: one editing or navigation key from the published enum.' });

/** Pixels and physical inputs only; no selectors, DOM descriptions, arbitrary URL or JavaScript. */
export const screenSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('look'), capture }).strict(),
  z.object({ action: z.literal('click'), ...observed, ...point }).strict(),
  z.object({ action: z.literal('move'), ...observed, ...point }).strict(),
  z.object({ action: z.literal('drag'), ...observed, ...point, toX: coordinate(), toY: coordinate() }).strict(),
  // An omitted wheel delta is 0; execution requires at least one of them.
  z.object({ action: z.literal('scroll'), ...observed, deltaX: z.number().finite().optional(), deltaY: z.number().finite().optional(), x: z.number().finite().optional(), y: z.number().finite().optional() }).strict(),
  z.object({ action: z.literal('type'), ...observed, text: z.string(required('Required for type: the literal text for the focused element.')).max(20000) }).strict(),
  z.object({ action: z.literal('press'), ...observed, key }).strict(),
  // History actions may omit observationId only while no current observation exists; execution enforces that.
  z.object({ action: z.literal('back'), ...observed, observationId: observationId.optional() }).strict(),
  z.object({ action: z.literal('forward'), ...observed, observationId: observationId.optional() }).strict(),
  z.object({ action: z.literal('reload'), ...observed, observationId: observationId.optional() }).strict(),
  // wait sends no input, so it observes without requiring an observationId.
  z.object({ action: z.literal('wait'), ...observed, observationId: observationId.optional(), milliseconds: z.number(required('Required for wait: 0 to 10000.')).int().min(0).max(10000) }).strict(),
], { error: (issue): string | undefined => issue.code === 'invalid_union' ? 'Expected one of '+[...screenActions].join(', ')+'.' : undefined });

export const screenActions = new Set(screenSchema.options.map(option => option.shape.action.value));

export type ScreenRequest = z.infer<typeof screenSchema>;
export interface ScreenFrame { data: string; mimeType: 'image/png'; capturedAt: string; elapsedMs: number; path?: string }
export function hashScreenFrames(
  frames: readonly { data: string; capturedAt: string }[],
): { capturedAt: string; sha256: string }[] {
  return frames.map(frame => ({
    capturedAt: frame.capturedAt,
    sha256: createHash('sha256').update(Buffer.from(frame.data, 'base64')).digest('hex'),
  }));
}
export interface ScreenResult {
  observationId: string;
  viewport: { width: number; height: number };
  /** The main frame navigated during this operation; frames show the page after that navigation. */
  navigated: boolean;
  frames: ScreenFrame[];
  action: { id: string; kind: ScreenRequest['action']; startedAt: string; durationMs: number; outcome: 'observed' | 'executed' | 'denied' | 'failed' | 'unknown' };
  /** Only with screenFollowPopups: the observed page changed during this operation, to a new tab the page opened (`popup`)
   * or, after a followed tab closed, back to the page that opened it (`opener`). Frames show that page; navigated refers to it. */
  pageSwitched?: 'popup' | 'opener';
}
/** Sanitized SCREEN_FAILED/SCREEN_INTERRUPTED `details.reason`; never page content. */
export type ScreenFailureReason = 'timeout' | 'cancelled' | 'navigation' | 'page-closed' | 'page-crashed' | 'dialog' | 'unknown';

/** Shared by input-opened and held dialogs; the dialog text is never included. */
export const screenDialogMessage = (dismissed: boolean) => 'A browser-native dialog opened'+(dismissed ? ' and was dismissed; observations continue on the same page' : '')+
  '. It cannot be observed by this viewport tool; this is a tool capability limit, not a product failure.';

// Journal headers keep plain display settings; credentials, headers, paths, endpoints and other values become markers.
const plainLaunch = new Set(['headless','channel','slowMo','chromiumSandbox','devtools']);
const plainContext = new Set(['viewport','screen','deviceScaleFactor','isMobile','hasTouch','locale','timezoneId','colorScheme','reducedMotion','forcedColors','contrast','javaScriptEnabled','bypassCSP','ignoreHTTPSErrors','offline','acceptDownloads','serviceWorkers','userAgent','permissions']);
const redact = (options: object | undefined, plain: Set<string>) => options &&
  Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined).map(([name, value]) => [name, plain.has(name) ? value : '[redacted]']));
export function redactLaunchEvidence(options: Partial<BrowserLaunchOptions> = {}): Record<string, unknown> | undefined {
  const { browser, headless, launchOptions, contextOptions, storageState, userDataDir, cdpEndpoint, wsEndpoint, cdpHeaders } = options;
  const evidence = Object.entries({ browser, headless, launchOptions: redact(launchOptions, plainLaunch), contextOptions: redact(contextOptions, plainContext),
    ...Object.fromEntries(Object.entries({ storageState, userDataDir, cdpEndpoint, wsEndpoint, cdpHeaders }).filter(([, value]) => value !== undefined).map(([name]) => [name, '[redacted]'])) })
    .filter(([, value]) => value !== undefined);
  return evidence.length ? Object.fromEntries(evidence) : undefined;
}

/** Field-level feedback naming the action and field paths; never echoes supplied values. */
export function invalidScreenRequest(input: unknown, issues: readonly { path: readonly PropertyKey[]; message: string }[], observationId?: string): BrowserError {
  const kind = input && typeof input === 'object' && 'action' in input && typeof input.action === 'string' && (screenActions as Set<string>).has(input.action) ? input.action : undefined;
  const fields = issues.map(issue => ({ path: issue.path.map(String).join('.') || 'request', message: issue.message }));
  const error = new BrowserError('INVALID_ARGUMENT', `Invalid screen ${kind ? kind+' request' : 'request'}: ${fields.map(field => field.path+': '+field.message.replace(/\.$/, '')).join('; ')}.`);
  error.details = { ...(kind ? { action: kind } : {}), issues: fields, ...(observationId ? { observationId } : {}) };
  return error;
}
