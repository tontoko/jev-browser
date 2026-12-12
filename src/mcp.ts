import { version } from './version.js';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { JevBrowser } from './browser.js';
import { commandSchemas, commandDescriptions, commandReadOnly, executeCommand, parseCommand, type Command, type CommandName } from './commands.js';
import { BrowserError, publicError } from './errors.js';
import { capabilityEnabled, requireCapability, type Capability } from './capabilities.js';
import type { ScreenResult } from './screen.js';
import { screenToolSchema } from './screen-tool.js';
import { redactSecrets } from './redact.js';
import { parseWithSchema } from './validation.js';

export type ToolProfile = 'full' | 'compact' | 'minimal';

const COMPACT_CORE_TOOLS: readonly CommandName[] = [
  'goto',
  'snapshot',
  'snapshot_diff',
  'find_elements',
  'diagnose',
  'click',
  'type',
  'run',
  'batch_execute',
  'close',
];

const MINIMAL_CORE_TOOLS: readonly CommandName[] = ['close'];

const toolsCatalogSchema = z.object({
  query: z.string().min(1).optional().describe('Optional case-insensitive filter matched against command name or description.'),
  category: z.enum(['all', 'read', 'write']).optional().describe('Filter by all, read (read-only), or write (mutating) commands (default all).'),
  command: z.string().trim().min(1).optional().describe('Optional exact command name (with or without the browser_ prefix) to look up and return its JSON inputSchema.'),
  includeSchema: z.boolean().default(false).describe('Include JSON Schema inputSchema on each returned tool entry (default false; automatically true when command is specified).'),
}).strict();

const gatewayCallSchema = z.object({
  command: z.string().min(1).describe('Browser command name without the browser_ prefix, e.g. snapshot, click, navigate, tabs.'),
  args: z.record(z.string(), z.unknown()).optional().describe('Arguments object for the command.'),
}).strict();

/** Expose exact JSON Schema for MCP discovery while delegating runtime validation to our structured error formatter. */
function passthroughToolSchema<T extends z.ZodType>(schema: T): T {
  const std = schema['~standard'];
  return {
    '~standard': {
      ...std,
      validate: (value: unknown) => ({ value }),
    },
  } as unknown as T;
}

function projectCommandInputSchema(name: CommandName): Record<string, unknown> {
  const schema: z.ZodType = name === 'screen' ? screenToolSchema : commandSchemas[name];
  return z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
}

/**
 * The caller owns the borrowed core, or its lazy factory's lifetime. Tool calls run one at a time, in arrival order.
 * `capabilities` lists the enabled opt-in tool groups; tools of other groups are not registered. Omitted, every tool is registered.
 * `vision` (lazy factory only) registers browser_screen_decide; a started core reports its own `hasVision`.
 * `toolProfile` controls the startup tool catalog size: `full` (default), `compact` (core + adaptive gateway), or `minimal` (gateway + close only).
 */
export function createMcpServer(
  browser: JevBrowser | (() => Promise<JevBrowser>),
  options: {
    screenOnly?: boolean;
    capabilities?: readonly Capability[];
    vision?: boolean;
    toolProfile?: ToolProfile;
    redact?: boolean;
  } = {},
): McpServer {
  const server = new McpServer({ name: 'jev-browser', version });
  const screenOnly = typeof browser === 'function' ? options.screenOnly === true : browser.screenOnly;
  // browser_screen_decide is listed only when an image endpoint is configured; for a lazy factory, `vision` says so.
  const vision = typeof browser === 'function' ? options.vision === true : browser.hasVision;
  const redact = options.redact !== false;
  const toolProfile: ToolProfile = screenOnly ? 'full' : (options.toolProfile ?? 'full');
  let started = typeof browser !== 'function';
  const enabledNames: CommandName[] = (
    screenOnly
      ? (['screen', 'screen_decide', 'close'] as CommandName[])
      : (Object.keys(commandSchemas) as CommandName[]).filter(name => capabilityEnabled(options.capabilities, name))
  ).filter(name => name !== 'screen_decide' || vision);
  const enabledSet = new Set<CommandName>(enabledNames);

  // The core is exclusive and answers BUSY; clients commonly send parallel calls, so they wait here instead.
  let queue = Promise.resolve();
  const serial = async <T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> => {
    const previous = queue;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    queue = previous.then(() => done);
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) { abort(); return; }
        signal.addEventListener('abort', abort, { once: true });
        void previous.then(() => { signal.removeEventListener('abort', abort); resolve(); });
      });
      return await task();
    } finally { release(); }
  };

  const formatResult = (name: CommandName, result: object) => {
    if (name === 'screen') {
      const screen = result as ScreenResult;
      const rawMetadata = { ...screen, frames: screen.frames.map(({ data, path, ...frame }) => frame) };
      const metadata = redact ? redactSecrets(rawMetadata) : rawMetadata;
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(metadata) },
          ...screen.frames.map(frame => ({ type: 'image' as const, data: frame.data, mimeType: frame.mimeType })),
        ],
        structuredContent: metadata,
      };
    }
    if (name === 'screenshot' || name === 'take_screenshot') {
      const image = result as { data?: string; mimeType: string; path?: string; unchanged?: boolean; hash?: string; annotations?: unknown[] };
      if (image.unchanged === true || !image.data) {
        const meta = redact ? redactSecrets(image) : image;
        return { content: [{ type: 'text' as const, text: JSON.stringify(meta) }], structuredContent: meta as Record<string, unknown> };
      }
      const meta: Record<string, unknown> = {};
      if (image.path) meta.path = image.path;
      if (image.hash) meta.hash = image.hash;
      if (image.annotations) meta.annotations = redact ? redactSecrets(image.annotations) : image.annotations;
      return {
        content: [
          { type: 'image' as const, data: image.data, mimeType: image.mimeType },
          ...(Object.keys(meta).length ? [{ type: 'text' as const, text: JSON.stringify(meta) }] : []),
        ],
      };
    }
    const safe = redact ? redactSecrets(result) : result;
    return { content: [{ type: 'text' as const, text: JSON.stringify(safe) }], structuredContent: safe as Record<string, unknown> };
  };

  const invokeCommand = async (name: CommandName, args: unknown, mcpSignal: AbortSignal) => {
    mcpSignal.throwIfAborted();
    if (!enabledSet.has(name)) {
      requireCapability(options.capabilities, name);
      throw new BrowserError('INVALID_ARGUMENT', `Command ${name} is not enabled on this MCP server.`);
    }
    // A started core validates screen requests with the same schema and can report its current observationId.
    const command = name === 'screen' && started
      ? ({ ...(args as object), command: name } as Command)
      : parseCommand({ ...(args as object), command: name });
    // An explicit budget also covers waiting for earlier calls. Unparsed screen arguments are validated by the core.
    const timeoutMs = 'timeoutMs' in command ? command.timeoutMs : undefined;
    const signal = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
      ? AbortSignal.any([mcpSignal, AbortSignal.timeout(timeoutMs)])
      : mcpSignal;
    const execute = async () => {
      const core = typeof browser === 'function' ? await browser() : browser;
      started = true;
      return executeCommand(core, command, signal, options.capabilities);
    };
    // Close is not queued: like SDK close(), it can stop a long-running call.
    const result = name === 'close' ? await execute() : await serial(signal, execute);
    return formatResult(name, result);
  };

  const formatError = (error: unknown) => {
    const pub = publicError(error);
    const safe = redact ? redactSecrets(pub) : pub;
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ error: safe }) }] };
  };

  const directNames: CommandName[] = toolProfile === 'full'
    ? enabledNames
    : toolProfile === 'compact'
      ? COMPACT_CORE_TOOLS.filter(name => enabledSet.has(name))
      : MINIMAL_CORE_TOOLS.filter(name => enabledSet.has(name));

  for (const name of directNames) {
    const inputSchema: z.ZodType = name === 'screen' ? screenToolSchema : commandSchemas[name];
    const readOnly = commandReadOnly(name);
    server.registerTool(`browser_${name}`, {
      description: commandDescriptions[name],
      inputSchema,
      annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true },
    }, async (args, context) => {
      try {
        return await invokeCommand(name, args, context.mcpReq.signal);
      } catch (error) {
        return formatError(error);
      }
    });
  }

  if (toolProfile !== 'full') {
    server.registerTool('browser_tools', {
      description: 'List or search all enabled browser commands available through browser_query (read-only) and browser_execute (all commands). Pass command or includeSchema: true to inspect exact JSON inputSchema definitions on demand.',
      inputSchema: passthroughToolSchema(toolsCatalogSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    }, async (args) => {
      try {
        const parsed = parseWithSchema('browser_tools', toolsCatalogSchema, args ?? {});
        const q = parsed.query?.trim().toLowerCase();
        const category = parsed.category ?? 'all';
        const requestedCommand = parsed.command
          ? (parsed.command.startsWith('browser_') ? parsed.command.slice('browser_'.length) : parsed.command)
          : undefined;
        const includeSchema = parsed.includeSchema === true || requestedCommand !== undefined;
        const tools = enabledNames
          .filter(name => !requestedCommand || name === requestedCommand)
          .filter(name => category === 'all' || (category === 'read' ? commandReadOnly(name) : !commandReadOnly(name)))
          .filter(name => !q || name.toLowerCase().includes(q) || commandDescriptions[name].toLowerCase().includes(q))
          .map(name => ({
            command: name,
            readOnly: commandReadOnly(name),
            directTool: directNames.includes(name) ? `browser_${name}` : undefined,
            description: commandDescriptions[name],
            ...(includeSchema ? { inputSchema: projectCommandInputSchema(name) } : {}),
          }));
        const payload = { profile: toolProfile, total: tools.length, tools };
        return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }], structuredContent: payload };
      } catch (error) {
        return formatError(error);
      }
    });

    server.registerTool('browser_query', {
      description: 'Invoke any enabled read-only browser command by name (e.g. snapshot, snapshot_diff, find_elements, diagnose, console_messages, network_requests, frames, assert, extract). Rejects mutating commands.',
      inputSchema: passthroughToolSchema(gatewayCallSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    }, async (args, context) => {
      try {
        const parsed = parseWithSchema('browser_query', gatewayCallSchema, args ?? {});
        const normalized = (parsed.command.startsWith('browser_') ? parsed.command.slice('browser_'.length) : parsed.command) as CommandName;
        if (!Object.hasOwn(commandSchemas, normalized)) {
          throw new BrowserError('INVALID_ARGUMENT', `Unknown browser command: ${parsed.command}. Call browser_tools to list available commands.`);
        }
        if (!commandReadOnly(normalized)) {
          throw new BrowserError('INVALID_ARGUMENT', `Command ${normalized} is mutating; use browser_execute instead of browser_query.`);
        }
        return await invokeCommand(normalized, parsed.args ?? {}, context.mcpReq.signal);
      } catch (error) {
        return formatError(error);
      }
    });

    server.registerTool('browser_execute', {
      description: 'Invoke any enabled browser command by name (mutating or read-only, e.g. click, type, fill_form, tabs, select_option, batch_execute, take_screenshot). Respects --caps restrictions.',
      inputSchema: passthroughToolSchema(gatewayCallSchema),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    }, async (args, context) => {
      try {
        const parsed = parseWithSchema('browser_execute', gatewayCallSchema, args ?? {});
        const normalized = (parsed.command.startsWith('browser_') ? parsed.command.slice('browser_'.length) : parsed.command) as CommandName;
        if (!Object.hasOwn(commandSchemas, normalized)) {
          throw new BrowserError('INVALID_ARGUMENT', `Unknown browser command: ${parsed.command}. Call browser_tools to list available commands.`);
        }
        return await invokeCommand(normalized, parsed.args ?? {}, context.mcpReq.signal);
      } catch (error) {
        return formatError(error);
      }
    });
  }

  return server;
}
