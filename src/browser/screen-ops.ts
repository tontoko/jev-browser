import type { Page } from 'playwright-core';
import type { DecisionEngine } from '../decision.js';
import { BrowserError } from '../errors.js';
import {
  decideFromScreen,
  validateVisualRequest,
  type ImageUnderstanding,
  type ScreenDecideRequest,
  type VisualDecisionResult,
} from '../image-understanding.js';
import type { NativeBrowser } from '../native.js';
import { ScreenController, screenDialogMessage, type ScreenRequest, type ScreenResult } from '../screen.js';
import {
  judgeFromScreen,
  validateJudgeRequest,
  type ScreenJudge,
  type ScreenJudgeRequest,
  type ScreenJudgeResult,
} from '../screen-judge.js';
import type { BrowserOptions, OperationOptions } from '../types.js';
import { remainingTime, viewKeys, type Operation } from './shared.js';

export interface ScreenOpsHost {
  page: () => Page;
  options: BrowserOptions;
  launchEvidence?: Record<string, unknown>;
  screenOnly: boolean;
  startedAt: string;
  nativeBrowser: NativeBrowser;
  engine: () => DecisionEngine;
  selectPage: (page: Page) => Promise<void>;
  invalidatePlan: () => Promise<void>;
  getController: () => ScreenController | undefined;
  setController: (controller: ScreenController) => void;
  exclusive: <T>(options: OperationOptions, fn: (operation: Operation) => Promise<T>, command?: string) => Promise<T>;
}

export function ensureScreenController(host: ScreenOpsHost): ScreenController {
  let controller = host.getController();
  if (!controller) {
    controller = new ScreenController(
      () => host.page(),
      host.options.outputDir,
      () => {
        try {
          host.nativeBrowser.guard();
          return false;
        } catch {
          return true;
        }
      },
      host.launchEvidence,
      host.startedAt,
      host.screenOnly ? () => host.nativeBrowser.dismissDialogs() : undefined,
      host.options.screenFollowPopups ? page => host.selectPage(page) : undefined,
    );
    host.setController(controller);
  }
  return controller;
}

export async function runScreenOp(
  host: ScreenOpsHost,
  request: ScreenRequest,
  options: OperationOptions,
  operation: Operation,
): Promise<ScreenResult> {
  if (options.scope !== undefined) throw new BrowserError('INVALID_ARGUMENT', 'Screen capture cannot use a DOM scope.');
  if (viewKeys.some(key => options[key] !== undefined)) {
    throw new BrowserError('INVALID_ARGUMENT', 'Screen capture cannot use DOM observation limits or exclusions.');
  }
  const context = () => ({ signal: operation.signal, timeoutMs: remainingTime(operation) });
  try {
    return await ensureScreenController(host).execute(
      request,
      context,
      host.options.allowCommand
        ? async (req, op) => host.options.allowCommand!({ command: 'screen', request: structuredClone(req) }, op)
        : undefined,
      async action => {
        operation.effect = true;
        const result = await host.nativeBrowser.action(action);
        if (result.status !== 'dialog') return;
        if (host.screenOnly) await host.nativeBrowser.dismissDialogs();
        throw new BrowserError('SCREEN_DIALOG_UNSUPPORTED', screenDialogMessage(host.screenOnly));
      },
    );
  } finally {
    await host.invalidatePlan();
  }
}

export async function screenDecideOp(
  host: ScreenOpsHost,
  vision: ImageUnderstanding | undefined,
  request: ScreenDecideRequest,
  options: OperationOptions,
): Promise<VisualDecisionResult> {
  if (!vision) {
    throw new BrowserError(
      'CONFIG',
      'screenDecide needs an image-understanding endpoint. Pass the vision option (CLI/MCP: --vision-base-url and --vision-model).',
    );
  }
  validateVisualRequest({ state: request?.state ?? {}, questions: request?.questions });
  return host.exclusive(
    options,
    async operation => {
      const screen = await runScreenOp(
        host,
        { action: 'look', ...(request.capture ? { capture: request.capture } : {}) },
        options,
        operation,
      );
      return decideFromScreen(
        screen,
        { state: request.state ?? {}, questions: request.questions },
        { understand: vision, engine: host.engine(), signal: operation.signal },
      );
    },
    'screen',
  );
}

export async function screenJudgeOp(
  host: ScreenOpsHost,
  judge: (ScreenJudge & { defaultThreshold?: number }) | undefined,
  request: ScreenJudgeRequest,
  options: OperationOptions,
): Promise<ScreenJudgeResult> {
  if (!judge) throw new BrowserError('CONFIG', 'screenJudge needs a judge endpoint. Pass the judge option.');
  validateJudgeRequest(request);
  const kind = request.page ?? (host.screenOnly ? 'none' : 'text');
  if (host.screenOnly && kind !== 'none') {
    throw new BrowserError('INVALID_ARGUMENT', "A screen-only session sends pixels only; use page: 'none'.");
  }
  return host.exclusive(
    options,
    async operation => {
      const screen = await runScreenOp(host, { action: 'look' }, options, operation);
      const content =
        kind === 'html'
          ? await host.page().content()
          : kind === 'text'
            ? await host.page().evaluate(() => document.body?.innerText ?? '')
            : '';
      return judgeFromScreen(screen, request, { judge, page: { kind, content }, signal: operation.signal });
    },
    'screen',
  );
}
