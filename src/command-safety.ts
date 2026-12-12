import type { Command, CommandName } from './commands.js';

export interface McpToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export type CommandReadOnlyMode = 'always' | 'conditional' | 'never';

export interface CommandSafetySpec<K extends CommandName = CommandName> {
  readonly annotations: McpToolAnnotations;
  readonly isReadOnly?: (command: Extract<Command, { command: K }>) => boolean;
}

export type CommandSafetyRegistry = {
  readonly [K in CommandName]: CommandSafetySpec<K>;
};

const READ_ONLY: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const MUTATING_DESTRUCTIVE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const MUTATING_IDEMPOTENT: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const MUTATING_IDEMPOTENT_LOCAL: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATING_NON_DESTRUCTIVE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const MUTATING_NON_DESTRUCTIVE_LOCAL: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export const commandSafety: CommandSafetyRegistry = {
  // Pure read-only commands (cannot mutate state under any valid input)
  screen_decide: { annotations: READ_ONLY },
  snapshot: { annotations: READ_ONLY },
  snapshot_diff: { annotations: READ_ONLY },
  find_elements: { annotations: READ_ONLY },
  diagnose: { annotations: READ_ONLY },
  gpu_info: { annotations: READ_ONLY },
  read: { annotations: READ_ONLY },
  observe: { annotations: READ_ONLY },
  extract: { annotations: READ_ONLY },
  semantic_locate: { annotations: READ_ONLY },
  semantic_locate_batch: { annotations: READ_ONLY },
  semantic_compare: { annotations: READ_ONLY },
  semantic_assert: { annotations: READ_ONLY },
  semantic_compare_batch: { annotations: READ_ONLY },
  semantic_assert_batch: { annotations: READ_ONLY },
  screenshot: { annotations: READ_ONLY },
  frames: { annotations: READ_ONLY },
  assert: { annotations: READ_ONLY },
  wait_for: { annotations: READ_ONLY },

  // Conditionally read-only commands (readOnlyHint: false because mutating options/sub-actions exist)
  console_messages: {
    annotations: MUTATING_NON_DESTRUCTIVE,
    isReadOnly: cmd => cmd.clear !== true,
  },
  network_requests: {
    annotations: MUTATING_NON_DESTRUCTIVE,
    isReadOnly: cmd => cmd.clear !== true,
  },
  canvas_inspect: {
    annotations: MUTATING_NON_DESTRUCTIVE,
    isReadOnly: cmd => cmd.orbitSweep !== true && cmd.checkBottleneck !== true,
  },
  design_audit: {
    annotations: MUTATING_IDEMPOTENT,
    isReadOnly: cmd =>
      cmd.preset === undefined &&
      cmd.viewports === undefined &&
      cmd.colorSchemes === undefined &&
      cmd.checkReducedMotion !== true,
  },
  perf_audit: {
    annotations: MUTATING_IDEMPOTENT,
    isReadOnly: cmd => cmd.throttle !== 'mobile',
  },
  take_screenshot: {
    annotations: MUTATING_IDEMPOTENT,
    isReadOnly: cmd => cmd.filename === undefined,
  },
  tabs: {
    annotations: MUTATING_DESTRUCTIVE,
    isReadOnly: cmd => cmd.action === 'list',
  },
  downloads: {
    annotations: MUTATING_DESTRUCTIVE,
    isReadOnly: cmd => cmd.action === 'list',
  },
  cookies: {
    annotations: MUTATING_DESTRUCTIVE,
    isReadOnly: cmd => cmd.action === 'list',
  },
  storage: {
    annotations: MUTATING_DESTRUCTIVE,
    isReadOnly: cmd => cmd.action === 'get' || cmd.action === 'list',
  },
  webmcp: {
    annotations: MUTATING_DESTRUCTIVE,
    isReadOnly: cmd => cmd.action === 'list',
  },
  screen: {
    annotations: MUTATING_DESTRUCTIVE,
    isReadOnly: cmd => cmd.action === 'look',
  },

  // Non-destructive mutating commands
  goto: { annotations: MUTATING_IDEMPOTENT },
  navigate: { annotations: MUTATING_IDEMPOTENT },
  navigate_back: { annotations: MUTATING_NON_DESTRUCTIVE },
  navigate_forward: { annotations: MUTATING_NON_DESTRUCTIVE },
  reload: { annotations: MUTATING_NON_DESTRUCTIVE },
  hover: { annotations: MUTATING_IDEMPOTENT },
  select_option: { annotations: MUTATING_IDEMPOTENT },
  check: { annotations: MUTATING_IDEMPOTENT },
  fill_form: { annotations: MUTATING_IDEMPOTENT },
  preview_css: { annotations: MUTATING_IDEMPOTENT },
  pdf: { annotations: MUTATING_NON_DESTRUCTIVE },
  resize: { annotations: MUTATING_IDEMPOTENT_LOCAL },
  storage_state: { annotations: MUTATING_IDEMPOTENT_LOCAL },
  trace: { annotations: MUTATING_NON_DESTRUCTIVE_LOCAL },
  close: { annotations: MUTATING_IDEMPOTENT_LOCAL },

  // Destructive mutating commands
  click: { annotations: MUTATING_DESTRUCTIVE },
  type: { annotations: MUTATING_DESTRUCTIVE },
  drag: { annotations: MUTATING_DESTRUCTIVE },
  press_key: { annotations: MUTATING_DESTRUCTIVE },
  handle_dialog: { annotations: MUTATING_DESTRUCTIVE },
  file_upload: { annotations: MUTATING_DESTRUCTIVE },
  evaluate: { annotations: MUTATING_DESTRUCTIVE },
  init_script: { annotations: MUTATING_DESTRUCTIVE },
  route: { annotations: MUTATING_DESTRUCTIVE },
  mouse: { annotations: MUTATING_DESTRUCTIVE },
  batch_execute: { annotations: MUTATING_DESTRUCTIVE },
  act: { annotations: MUTATING_DESTRUCTIVE },
  run: { annotations: MUTATING_DESTRUCTIVE },
  resume: { annotations: MUTATING_DESTRUCTIVE },
};

export function commandAnnotations(name: CommandName): McpToolAnnotations {
  return { ...commandSafety[name].annotations };
}

export function commandReadOnly(name: CommandName): boolean {
  return commandSafety[name].annotations.readOnlyHint;
}

export function commandReadOnlyMode(name: CommandName): CommandReadOnlyMode {
  const spec = commandSafety[name];
  if (spec.annotations.readOnlyHint) return 'always';
  return spec.isReadOnly ? 'conditional' : 'never';
}

export function isReadOnlyCommand(command: Command): boolean {
  const spec = commandSafety[command.command];
  if (spec.annotations.readOnlyHint) return true;
  if (spec.isReadOnly) return (spec.isReadOnly as (cmd: Command) => boolean)(command);
  return false;
}
