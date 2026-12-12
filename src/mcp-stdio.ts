#!/usr/bin/env node
import { parseCLI } from './cli-options.js';
import { capabilityNames } from './capabilities.js';
import { assertNoMcpPositionals, reportStdioError, startMcpStdio } from './stdio.js';
import { version } from './version.js';

const help = `jev-browser-mcp — official MCP stdio server for jev-browser

  jev-browser-mcp [options]

Options:
  --url URL                    Initial page URL opened when the browser launches
  --tool-profile full|compact|minimal
                               MCP startup tool catalog profile (default full)
  --browser chromium|firefox|webkit  --headed
  --cdp-endpoint URL  --ws-endpoint URL  --user-data-dir DIR
  --storage-state FILE  --storage-state-ttl-ms N  --safety-policy-file FILE  --output-dir DIR
  --file-root DIR              Upload read root (repeatable); --file-root . allows cwd
  --caps LIST                  Enable opt-in tools (${capabilityNames.join(', ')})
  --allow-evaluate             Same as --caps evaluate
  --screen-only  --screen-follow-popups
  --viewport WxH  --reduced-motion  --color-scheme light|dark|no-preference  --locale TAG
  --options-file FILE          JSON launch/context options; explicit flags win
  --model NAME  --provider jev|openai  --base-url URL  --timeout-ms N
  --max-elements N  --max-texts N  --max-candidates N
  --trajectory-file FILE  --decision-cache-file FILE
  --block-resources LIST  --allowed-domains LIST  --allow-unverified-redirects
  --gpu auto|hardware|swiftshader  --gpu-inspect
  --vision-base-url URL  --vision-model NAME
  --help  --version

Startup and transport diagnostics are written as redacted JSON lines to stderr.
`;

function main(): void {
  const { values, positionals, options, capabilities } = parseCLI();
  if (values.version) {
    process.stdout.write(`${version}\n`);
    return;
  }
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  assertNoMcpPositionals(positionals);
  startMcpStdio(
    options,
    values.url,
    capabilities,
    values['tool-profile'] as 'full' | 'compact' | 'minimal' | undefined,
  );
}

try {
  main();
} catch (error) {
  process.exitCode = 1;
  reportStdioError(error);
}
