# AGENTS.md

## Commands

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run lint
npm run typecheck
npm run build
npm run check:arch
npm run check:rails
npm run check
npm run check:examples
npm run check:package
```

## Rules & Enforcement

| Rule | Enforced by |
| --- | --- |
| Zero lint warnings, zero lint suppressions (`biome-ignore`, `ts-ignore`, etc.), downward long-file ratchet | `npm run lint` (`biome lint --error-on-warnings` + `scripts/lint-policy.mjs`) |
| Strict TypeScript across `src/`, `examples/`, and packed `.tgz` | `npm run typecheck`, `npm run check:examples`, `npm run check:package` |
| Acyclic runtime graph, `src/workers.ts` free of Node/Playwright-core imports, `src/dom.ts` pure browser bundle, `#private` secrets, `commandSchemas === commandDescriptions` | `npm run check:arch` (`scripts/check-architecture.mjs`) |
| Security invariants & property-based rails | `npm run check:rails` |
| Real Chromium/Firefox/WebKit + Playwright peer compatibility (`>=1.62.0 <2`) | `.github/workflows/ci.yml` + `protect-main` ruleset (all 8 checks required) |
| Package name stays `@tontoko/jev-browser` unless explicitly changed together with `.github/workflows/ci.yml` | `.github/workflows/ci.yml` release assertion |

## Design Boundaries

- **Pure standalone OSS**: Keep zero coupling to private product internals or private domains. Every feature must be verified with real local Playwright/HTTP fixtures without requiring external API keys (`JEV_API_KEY=''`).
- **Deterministic oracles only**: `until`, Playwright assertions, and structured `extract` evidence decide pass/fail. Never treat model confidence or self-reported completion as a verified pass.
- **`statewalk` integration contract (loose coupling)**: Integrate via plain JSON `Trace` (`{ init, steps: [{ action, kind: "action" | "environment", param? }], fault? }`) with zero hard runtime dependency on `statewalk`. Replay selected traces against real browser pages (including optional multi-page mapping and deterministic post-step state/DOM assertions); never invoke `JevBrowser` inside a state-space BFS loop.
