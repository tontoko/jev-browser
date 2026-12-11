import { redactSecrets } from './redact.js';
import { writeSecureFileSync } from './secure-fs.js';
import type { RunResult } from './types.js';

export interface RunReportMeta {
  title?: string;
  instruction?: string;
  generatedAt?: string;
}

const esc = (value: unknown): string =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

/**
 * Renders a zero-dependency, self-contained HTML execution report for a RunResult
 * (timings, replay vs LLM usage, step trace, postAudit/postJudge gates, network matches, console errors).
 */
export function renderRunReportHtml(rawResult: RunResult, rawMeta: RunReportMeta = {}): string {
  const result = redactSecrets(rawResult);
  const meta = redactSecrets(rawMeta);
  const title = meta.title ?? 'jev-browser Run Report';
  const generatedAt = meta.generatedAt ?? new Date().toISOString();
  const isHealed = result.status === 'healed' || result.replay?.verdict === 'healed';
  const statusColor = isHealed ? '#d97706' : result.status === 'complete' ? '#16a34a' : result.status === 'unverified' ? '#d97706' : '#dc2626';
  const replayLabel = result.replay
    ? result.replay.hit
      ? result.replay.repairedSteps
        ? `Self-Healed Replay (${result.replay.replayedSteps} replayed, ${result.replay.repairedSteps} healed)`
        : `Zero-LLM Replay (${result.replay.replayedSteps} steps)`
      : `LLM Fallback (${result.replay.replayedSteps} replayed, ${result.replay.fallbackSteps} fallback)`
    : 'Live Run';

  const stepRows = result.steps
    .map((step, i) => {
      const a = step.plan.action;
      const target = a.target ? `${a.target.role || a.target.tag} "${a.target.name}"` : a.direction ?? a.key ?? '—';
      const model = step.plan.decision.model ?? step.plan.decision.models?.join(', ') ?? '—';
      return `<tr><td>${i + 1}</td><td><code>${esc(a.kind)}</code></td><td>${esc(target)}</td><td><code>${esc(model)}</code></td><td>${(step.plan.confidence * 100).toFixed(0)}%</td><td><code>${esc(step.url)}</code></td></tr>`;
    })
    .join('\n');

  const auditSection = result.audit?.length
    ? `<section><h2>Post-Run Semantic Audit (${result.audit.length})</h2><table><thead><tr><th>Status</th><th>Source</th><th>Actual</th><th>Confidence</th></tr></thead><tbody>${result.audit
        .map(a => `<tr><td>${esc(a.status)}</td><td>${esc(a.source)}</td><td>${esc(a.evidence.text)}</td><td>${(a.confidence * 100).toFixed(0)}%</td></tr>`)
        .join('')}</tbody></table></section>`
    : '';

  const judgeSection = result.judge
    ? `<section><h2>Post-Run Screen Judge (${result.judge.passed ? 'PASSED' : 'FAILED'})</h2><table><thead><tr><th>Item</th><th>Passed</th><th>Probability</th><th>Threshold</th></tr></thead><tbody>${Object.entries(result.judge.items)
        .map(([id, item]) => `<tr><td><code>${esc(id)}</code></td><td>${item.passed ? 'yes' : 'no'}</td><td>${(item.probability * 100).toFixed(1)}%</td><td>${(item.threshold * 100).toFixed(0)}%</td></tr>`)
        .join('')}</tbody></table></section>`
    : '';

  const networkSection = result.matchedNetwork?.length
    ? `<section><h2>Matched Network Responses</h2><table><thead><tr><th>Method</th><th>Status</th><th>URL</th></tr></thead><tbody>${result.matchedNetwork
        .map(n => `<tr><td><code>${esc(n.method)}</code></td><td>${n.status}</td><td><code>${esc(n.url)}</code></td></tr>`)
        .join('')}</tbody></table></section>`
    : '';

  const healsSection = result.replay?.heals?.length
    ? `<section style="border:1px solid #d9770688;border-radius:8px;padding:12px;margin-top:16px"><h2>HEALED Locator Diff Patches (${result.replay.heals.length})</h2><table><thead><tr><th>Step</th><th>Kind</th><th>Before (Recorded)</th><th>After (Healed)</th><th>Conf</th></tr></thead><tbody>${result.replay.heals
        .map(h => `<tr><td>${h.stepIndex + 1}</td><td><code>${esc(h.kind)}</code></td><td><code>- ${esc(h.playwrightPatch.before)}</code></td><td><code>+ ${esc(h.playwrightPatch.after)}</code></td><td>${(h.confidence * 100).toFixed(0)}%</td></tr>`)
        .join('')}</tbody></table></section>`
    : '';

  const designSection = result.designAudit
    ? `<section><h2>Design Audit (${result.designAudit.passed ? 'PASSED' : 'FAILED'} · Score ${result.designAudit.score}/100)</h2><p>Errors: ${result.designAudit.totalErrors}, Warnings: ${result.designAudit.totalWarnings}</p></section>`
    : '';

  const perfSection = result.perfAudit
    ? `<section><h2>Performance &amp; Server-Timing (${result.perfAudit.passed ? 'PASSED' : 'VIOLATIONS'})</h2><p>TTFB: ${result.perfAudit.timing.ttfbMs}ms · LCP: ${result.perfAudit.timing.lcpMs ?? '—'}ms · FPS: ${result.perfAudit.animation.fps} · 4xx: ${result.perfAudit.health.http4xxCount} · 5xx: ${result.perfAudit.health.http5xxCount} · Console Errors: ${result.perfAudit.health.consoleErrorCount}</p>${Object.keys(result.perfAudit.serverTimingSummary).length ? `<table><thead><tr><th>Server-Timing Metric</th><th>Count</th><th>Max (ms)</th><th>Total (ms)</th></tr></thead><tbody>${Object.entries(result.perfAudit.serverTimingSummary).map(([k, v]) => `<tr><td><code>${esc(k)}</code></td><td>${v.count}</td><td>${v.maxMs}</td><td>${v.totalMs}</td></tr>`).join('')}</tbody></table>` : ''}</section>`
    : '';

  const policySection = result.blockedPolicyEvents?.length
    ? `<section><h2>Safety Policy Blocked Events (${result.blockedPolicyEvents.length})</h2><ul>${result.blockedPolicyEvents.map(ev => `<li><code>${esc(ev.method)} ${esc(ev.url)}</code> — ${esc(ev.reason)}</li>`).join('')}</ul></section>`
    : '';

  const errorsSection = result.consoleErrors?.length
    ? `<section class="errors"><h2>Console Errors (${result.consoleErrors.length})</h2><ul>${result.consoleErrors.map(e => `<li><code>${esc(e)}</code></li>`).join('')}</ul></section>`
    : '';

  const timings = result.timings;
  const usage = result.usage;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
  body { max-width: 980px; margin: 24px auto; padding: 0 16px; line-height: 1.5; }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; border-bottom: 1px solid #8884; padding-bottom: 12px; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-weight: 600; font-size: 13px; color: #fff; background: ${statusColor}; }
  .pill { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 13px; border: 1px solid #8886; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; margin: 16px 0; }
  .card { border: 1px solid #8884; border-radius: 8px; padding: 10px 12px; }
  .card .label { font-size: 12px; opacity: 0.75; }
  .card .val { font-size: 20px; font-weight: 700; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
  th, td { border-bottom: 1px solid #8883; text-align: left; padding: 6px 8px; vertical-align: top; }
  code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
  .errors { border: 1px solid #dc262688; border-radius: 8px; padding: 12px; margin-top: 16px; }
</style>
</head>
<body>
<header>
  <div>
    <h1 style="margin:0;font-size:20px">${esc(title)}</h1>
    ${meta.instruction ? `<div style="opacity:0.8;font-size:13px">${esc(meta.instruction)}</div>` : ''}
  </div>
  <div style="display:flex;gap:8px;align-items:center">
    <span class="badge">${esc(result.status)} (${esc(result.reason)})</span>
    <span class="pill">${esc(replayLabel)}</span>
  </div>
</header>
<div class="grid">
  <div class="card"><div class="label">Total Time</div><div class="val">${timings ? `${timings.totalMs} ms` : '—'}</div></div>
  <div class="card"><div class="label">LLM Requests</div><div class="val">${usage?.requests ?? 0}</div></div>
  <div class="card"><div class="label">Input / Output Tokens</div><div class="val">${usage ? `${usage.inputTokens} / ${usage.outputTokens}` : '0 / 0'}</div></div>
  <div class="card"><div class="label">Provider / Obs / Wait</div><div class="val" style="font-size:15px">${timings ? `${timings.providerMs} / ${timings.observationMs} / ${timings.waitMs} ms` : '—'}</div></div>
</div>
<section>
  <h2>Executed Steps (${result.steps.length})</h2>
  <table>
    <thead><tr><th>#</th><th>Kind</th><th>Target</th><th>Model / Source</th><th>Conf</th><th>URL</th></tr></thead>
    <tbody>${stepRows || '<tr><td colspan="6">No steps executed.</td></tr>'}</tbody>
  </table>
</section>
${healsSection}
${designSection}
${perfSection}
${policySection}
${auditSection}
${judgeSection}
${networkSection}
${errorsSection}
<footer style="margin-top:24px;opacity:0.6;font-size:12px">Generated by jev-browser at ${esc(generatedAt)}</footer>
</body>
</html>`;
}

/** Writes the self-contained HTML run report to `filePath` and returns `filePath`. */
export function writeRunReport(result: RunResult, filePath: string, meta: RunReportMeta = {}): string {
  writeSecureFileSync(filePath, renderRunReportHtml(result, meta));
  return filePath;
}
