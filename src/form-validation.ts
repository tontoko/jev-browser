import type { Frame } from 'playwright-core';
import type { Captured, ElementRef } from './observation.js';
import type { RunBlocker, ValidationErrorInfo } from './types.js';

export interface FormControlIssue extends ValidationErrorInfo {
  role: string;
  frame: number;
}

export interface FormValidationInspection {
  hasForm: boolean;
  bypassed: boolean;
  valid: boolean;
  missingRequired: FormControlIssue[];
  validationErrors: FormControlIssue[];
}

interface ActiveValidationProbe {
  form: HTMLFormElement;
  listener: (event: Event) => void;
  errors: ValidationErrorInfo[];
}

const MAX_VALIDATION_MESSAGE_LEN = 240;
const MAX_PROBED_ERRORS = 20;

/**
 * Inspects the owning `<form>` of a target control/submitter with full HTML5/ARIA semantics:
 * - Bypasses native constraint validation when `form.noValidate` or `submitter.formNoValidate` is true.
 * - Ignores hidden, inert, or non-validating (`!control.willValidate`) controls (e.g. hidden wizard steps).
 * - Separates empty visible required controls (`missingRequired`) from constraint/custom/ARIA failures (`validationErrors`).
 */
export async function inspectFormValidation(
  formRef: ElementRef,
  submitterRef?: ElementRef,
): Promise<FormValidationInspection> {
  const submitterHandle = submitterRef && submitterRef.frame === formRef.frame ? submitterRef.handle : null;
  const frameIndex = formRef.info.frame;
  return formRef.handle.evaluate(
    (el, args) => {
      const { submitterEl, frame, maxLen } = args;
      const normalize = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
      const isInertOrHidden = (node: Element): boolean => {
        let cur: Element | null = node;
        while (cur) {
          if (cur.closest('[inert],[hidden],[aria-hidden="true"]')) return true;
          const root = cur.getRootNode();
          cur = root instanceof ShadowRoot ? root.host : null;
        }
        if (node.getClientRects().length === 0) return true;
        const style = getComputedStyle(node);
        return style.display === 'none' || style.visibility === 'hidden';
      };
      const isAriaInvalid = (node: Element): boolean => {
        const value = node.getAttribute('aria-invalid');
        return value !== null && value !== '' && value !== 'false';
      };
      const resolveErrorMessage = (node: Element): string | undefined => {
        const ids = (node.getAttribute('aria-errormessage') ?? '').split(/\s+/).filter(Boolean);
        if (!ids.length) return undefined;
        const root = node.getRootNode() as Document | ShadowRoot;
        if (typeof root.getElementById !== 'function') return undefined;
        const parts: string[] = [];
        for (const id of ids) {
          const target = root.getElementById(id);
          if (!target || isInertOrHidden(target)) continue;
          const text = normalize((target as HTMLElement).innerText ?? target.textContent);
          if (text) parts.push(text);
        }
        const joined = normalize(parts.join(' ')).slice(0, maxLen);
        return joined || undefined;
      };
      const jevDom = (globalThis as Record<string, unknown>).__jevDomV1 as
        | { describe?: (n: Element) => { info: { name: string; role: string } } }
        | undefined;
      const describeControl = (node: Element): { name: string; role: string } => {
        try {
          if (jevDom?.describe) {
            const d = jevDom.describe(node);
            return { name: d.info.name, role: d.info.role || node.tagName.toLowerCase() };
          }
        } catch {
          // fallback below
        }
        const labels = (node as HTMLInputElement).labels;
        const labelText = labels && labels.length > 0 ? normalize(labels[0]?.textContent) : '';
        const name = normalize(node.getAttribute('aria-label') ?? labelText) || node.getAttribute('name') || node.id || '';
        return { name, role: node.getAttribute('role') ?? node.tagName.toLowerCase() };
      };

      const submitterNode = submitterEl instanceof Element ? (submitterEl.closest('button,input') ?? submitterEl) : null;
      const form =
        (submitterNode as HTMLButtonElement | null)?.form ??
        submitterNode?.closest('form') ??
        (el as HTMLInputElement).form ??
        el.closest('form');
      if (!form) {
        return { hasForm: false, bypassed: false, valid: true, missingRequired: [], validationErrors: [] };
      }

      const formNoValidate = form.noValidate === true;
      const submitterNoValidate =
        (submitterNode instanceof HTMLButtonElement || submitterNode instanceof HTMLInputElement) &&
        submitterNode.formNoValidate === true;
      const bypassed = formNoValidate || submitterNoValidate;

      if (submitterNoValidate) {
        return { hasForm: true, bypassed: true, valid: true, missingRequired: [], validationErrors: [] };
      }

      const missingRequired: FormControlIssue[] = [];
      const validationErrors: FormControlIssue[] = [];

      for (const control of Array.from(form.elements)) {
        if (isInertOrHidden(control)) continue;
        const validatable =
          control instanceof HTMLInputElement ||
          control instanceof HTMLTextAreaElement ||
          control instanceof HTMLSelectElement;
        const disabled = control.matches(':disabled,[aria-disabled="true"]');
        const ariaInvalid = !disabled && isAriaInvalid(control);
        const nativeInvalid = !bypassed && validatable && control.willValidate && !control.validity.valid;
        if (!nativeInvalid && !ariaInvalid) continue;

        const { name, role } = describeControl(control);
        const fieldName = control.getAttribute('name') || undefined;
        const inputType = control instanceof HTMLInputElement ? control.type : undefined;
        const validationMessage = nativeInvalid
          ? normalize((control as HTMLInputElement).validationMessage).slice(0, maxLen)
          : '';
        const errorMessage = resolveErrorMessage(control);
        const valueMissing = nativeInvalid ? (control as HTMLInputElement).validity.valueMissing : false;
        const customError = nativeInvalid ? (control as HTMLInputElement).validity.customError : false;

        const issue: FormControlIssue = {
          name,
          ...(fieldName ? { fieldName } : {}),
          tag: control.tagName.toLowerCase(),
          ...(inputType ? { inputType } : {}),
          role,
          frame,
          validationMessage,
          ...(errorMessage ? { errorMessage } : {}),
          ...(valueMissing ? { valueMissing: true } : {}),
          ...(customError ? { customError: true } : {}),
          ...(ariaInvalid ? { ariaInvalid: true } : {}),
        };

        if (valueMissing && !customError && !ariaInvalid) {
          missingRequired.push(issue);
        } else {
          validationErrors.push(issue);
        }
      }

      return {
        hasForm: true,
        bypassed,
        valid: missingRequired.length === 0 && validationErrors.length === 0,
        missingRequired,
        validationErrors,
      };
    },
    { submitterEl: submitterHandle, frame: frameIndex, maxLen: MAX_VALIDATION_MESSAGE_LEN },
  );
}

/**
 * Attaches a scoped capture-phase `invalid` listener on the target's owning `<form>`
 * when native constraint validation is active, returning a probe key to collect after dispatch.
 */
export async function attachValidationProbe(ref: ElementRef): Promise<string | null> {
  return ref.handle.evaluate(
    (el, args) => {
      const { maxLen, maxErrors } = args;
      const submitter = el.closest('button,input') ?? el;
      const form =
        (submitter as HTMLButtonElement).form ??
        submitter.closest('form') ??
        (el as HTMLInputElement).form ??
        el.closest('form');
      if (!form || form.noValidate) return null;
      if (
        (submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) &&
        submitter.formNoValidate
      ) {
        return null;
      }

      const normalize = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
      const isHidden = (node: Element): boolean => {
        if (node.getClientRects().length === 0) return true;
        const style = getComputedStyle(node);
        return style.display === 'none' || style.visibility === 'hidden';
      };
      const resolveErrorMessage = (node: Element): string | undefined => {
        const ids = (node.getAttribute('aria-errormessage') ?? '').split(/\s+/).filter(Boolean);
        if (!ids.length) return undefined;
        const root = node.getRootNode() as Document | ShadowRoot;
        if (typeof root.getElementById !== 'function') return undefined;
        const parts: string[] = [];
        for (const id of ids) {
          const target = root.getElementById(id);
          if (!target || isHidden(target)) continue;
          const text = normalize((target as HTMLElement).innerText ?? target.textContent);
          if (text) parts.push(text);
        }
        const joined = normalize(parts.join(' ')).slice(0, maxLen);
        return joined || undefined;
      };
      const jevDom = (globalThis as Record<string, unknown>).__jevDomV1 as
        | { describe?: (n: Element) => { info: { name: string } } }
        | undefined;

      const errors: ValidationErrorInfo[] = [];
      const seen = new Set<Element>();
      const listener = (event: Event) => {
        const target = event.target;
        if (!(target instanceof Element) || seen.has(target) || errors.length >= maxErrors) return;
        seen.add(target);
        let name = '';
        try {
          if (jevDom?.describe) name = jevDom.describe(target).info.name;
        } catch {
          // fallback below
        }
        if (!name) {
          const labels = (target as HTMLInputElement).labels;
          const labelText = labels && labels.length > 0 ? normalize(labels[0]?.textContent) : '';
          name = normalize(target.getAttribute('aria-label') ?? labelText) || target.getAttribute('name') || target.id || '';
        }
        const fieldName = target.getAttribute('name') || undefined;
        const inputType = target instanceof HTMLInputElement ? target.type : undefined;
        const validatable =
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement;
        const validationMessage = validatable
          ? normalize(target.validationMessage).slice(0, maxLen)
          : '';
        const errorMessage = resolveErrorMessage(target);
        const valueMissing = validatable ? target.validity.valueMissing : false;
        const customError = validatable ? target.validity.customError : false;
        const ariaInvalidAttr = target.getAttribute('aria-invalid');
        const ariaInvalid = ariaInvalidAttr !== null && ariaInvalidAttr !== '' && ariaInvalidAttr !== 'false';
        errors.push({
          name,
          ...(fieldName ? { fieldName } : {}),
          tag: target.tagName.toLowerCase(),
          ...(inputType ? { inputType } : {}),
          validationMessage,
          ...(errorMessage ? { errorMessage } : {}),
          ...(valueMissing ? { valueMissing: true } : {}),
          ...(customError ? { customError: true } : {}),
          ...(ariaInvalid ? { ariaInvalid: true } : {}),
        });
      };

      const key = `__jevVal_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
      form.addEventListener('invalid', listener, { capture: true });
      (globalThis as Record<string, unknown>)[key] = { form, listener, errors } satisfies ActiveValidationProbe;
      return key;
    },
    { maxLen: MAX_VALIDATION_MESSAGE_LEN, maxErrors: MAX_PROBED_ERRORS },
  );
}

/**
 * Removes the capture-phase `invalid` listener installed by `attachValidationProbe`
 * and returns any captured validation errors. Returns `[]` if navigation replaced the document.
 */
export async function collectValidationProbe(frame: Frame, key: string): Promise<ValidationErrorInfo[]> {
  try {
    return await frame.evaluate(probeKey => {
      const store = globalThis as Record<string, unknown>;
      const probe = store[probeKey] as ActiveValidationProbe | undefined;
      if (!probe) return [];
      try {
        probe.form.removeEventListener('invalid', probe.listener, { capture: true });
      } finally {
        delete store[probeKey];
      }
      return probe.errors;
    }, key);
  } catch {
    return [];
  }
}

/** Converts form validation issues into structured `RunBlocker[]` with matched snapshot refs when available. */
export function toFormBlockers(
  issues: FormControlIssue[],
  reason: 'validation' | 'missing-value',
  observed?: Captured,
): RunBlocker[] {
  return issues.map(issue => {
    const matched = observed?.data.elements.find(
      el =>
        el.frame === issue.frame &&
        el.tag === issue.tag &&
        ((issue.fieldName && el.fieldName === issue.fieldName) || (issue.name && el.name === issue.name)),
    );
    return {
      reason,
      target: {
        ref: matched?.id ?? '',
        name: issue.name || matched?.name || issue.fieldName || issue.tag,
        role: matched?.role ?? issue.role,
        frame: issue.frame,
      },
      ...(issue.validationMessage ? { validationMessage: issue.validationMessage } : {}),
      ...(issue.errorMessage ? { errorMessage: issue.errorMessage } : {}),
    };
  });
}
