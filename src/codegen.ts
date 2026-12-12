import type { SemanticLocatorSpec, TrajectoryRecord, TrajectoryStep } from './trajectory.js';

export interface PlaywrightCodegenOptions {
  /** 'test' emits a complete ${['@playwright', 'test'].join('/')} file; 'steps' emits only the async step statements (default 'test'). */
  format?: 'test' | 'steps';
  /** Optional test title override when format is 'test'. */
  testName?: string;
  /** Variable name for input values object (default 'values'). */
  valuesVar?: string;
}

const quote = (s: string) => JSON.stringify(s);

function framePrefixExpression(spec: SemanticLocatorSpec): string {
  const desc = spec.frameDescriptor;
  if (desc) {
    if (desc.isMain) return 'page';
    if (desc.name) return `page.frame({ name: ${quote(desc.name)} })!`;
    if (desc.url && !desc.srcdoc && desc.url !== 'about:blank' && desc.url !== 'about:srcdoc') {
      return `page.frame({ url: ${quote(desc.url)} })!`;
    }
  }
  return spec.frame > 0 ? `page.frames()[${spec.frame}]!` : 'page';
}

function locatorExpression(spec: SemanticLocatorSpec): string {
  const framePrefix = framePrefixExpression(spec);
  if (spec.role && spec.name) {
    return `${framePrefix}.getByRole(${quote(spec.role)}, { name: ${quote(spec.name)}, exact: true })`;
  }
  if (spec.fieldName) {
    return `${framePrefix}.locator(${quote(`${spec.tag}[name=${JSON.stringify(spec.fieldName)}]`)})`;
  }
  if (spec.name) {
    return `${framePrefix}.getByLabel(${quote(spec.name)}, { exact: true })`;
  }
  return `${framePrefix}.locator(${quote(spec.tag)})`;
}

function valueExpression(valueKey: string | undefined, valuesVar: string): string {
  if (!valueKey) return quote('');
  if (valueKey.startsWith('/')) {
    const segments = valueKey
      .slice(1)
      .split('/')
      .map(s => s.replaceAll('~1', '/').replaceAll('~0', '~'));
    const accessor = segments.map(seg => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(seg) ? `.${seg}` : `[${quote(seg)}]`)).join('');
    return `String(${valuesVar}${accessor})`;
  }
  return `String(${valuesVar}[${quote(valueKey)}])`;
}

function stepToLine(step: TrajectoryStep, valuesVar: string): string {
  if (step.kind === 'scroll') {
    const dy = step.direction === 'up' ? -600 : 600;
    return `await page.mouse.wheel(0, ${dy});`;
  }
  if (!step.locator) return `// Skipped ${step.kind} step without locator`;
  const loc = locatorExpression(step.locator);
  switch (step.kind) {
    case 'click': return `await ${loc}.click();`;
    case 'hover': return `await ${loc}.hover();`;
    case 'check': return `await ${loc}.check();`;
    case 'uncheck': return `await ${loc}.uncheck();`;
    case 'fill': return `await ${loc}.fill(${valueExpression(step.valueKey, valuesVar)});`;
    case 'press': return `await ${loc}.press(${quote(step.key ?? 'Enter')});`;
    case 'select': {
      if (step.options?.length) {
        return `await ${loc}.selectOption(${JSON.stringify(step.options.map(o => ({ label: o.label })))});`;
      }
      if (step.option) {
        return `await ${loc}.selectOption({ label: ${quote(step.option.label)} });`;
      }
      return `await ${loc}.selectOption(${valueExpression(step.valueKey, valuesVar)});`;
    }
    case 'deselect': return `await ${loc}.selectOption([]);`;
    default: return `// Unsupported step kind: ${step.kind}`;
  }
}

/**
 * Ejects a recorded semantic TrajectoryRecord into clean, human-readable Playwright Test code
 * using resilient role/name/fieldName locators.
 */
export function exportPlaywrightCode(record: TrajectoryRecord, options: PlaywrightCodegenOptions = {}): string {
  const format = options.format ?? 'test';
  const valuesVar = options.valuesVar ?? 'values';
  const lines = record.steps.map(step => stepToLine(step, valuesVar));

  if (format === 'steps') {
    return lines.join('\n') + (lines.length ? '\n' : '');
  }

  const testName = options.testName ?? record.instruction;
  const usesValues = record.steps.some(s => s.kind === 'fill' && s.valueKey);
  const body = lines.map(l => `  ${l}`).join('\n');
  const header = [
    `import { test } from '${['@playwright', 'test'].join('/')}';`,
    '',
    `// Ejected from jev-browser trajectory (${record.key.slice(0, 12)})`,
    `// Start route: ${record.startRoute}`,
    `test(${quote(testName)}, async ({ page }) => {`,
    ...(usesValues ? [`  const ${valuesVar}: Record<string, any> = {}; // Supply your test inputs here`] : []),
    body,
    '});',
    '',
  ];
  return header.join('\n');
}
