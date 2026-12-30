import type { FormFieldDescriptor, FormFieldKind, HitlReason } from '../../domain/browser-profile.js';

export interface PageInputSummary {
  name?: string;
  id?: string;
  type?: string;
  label?: string;
  placeholder?: string;
  selector?: string;
}

export interface PageInspection {
  url: string;
  title: string;
  bodyText: string;
  inputs: PageInputSummary[];
}

export interface HitlDetectionResult {
  needed: boolean;
  reason?: HitlReason;
  message?: string;
  suggestedFields: FormFieldDescriptor[];
}

const CAPTCHA_PATTERN =
  /captcha|verify you are human|are you a robot|security verification|cloudflare turnstile|hcaptcha|recaptcha|arkose/i;
const TWO_FACTOR_PATTERN =
  /two[- ]?factor|two[- ]?step|2fa|verification code|one[- ]?time|authenticator app|enter the code|security code|sms code|otp/i;
const AUTH_URL_PATTERN = /\/(login|signin|sign-in|auth|uas\/login|i\/flow\/login|checkpoint)/i;
const AUTH_TEXT_PATTERN = /sign in|log in|enter your password|welcome back/i;

function classifyFieldKind(input: PageInputSummary): FormFieldKind {
  const type = (input.type || '').toLowerCase();
  const hint = `${input.name || ''} ${input.id || ''} ${input.label || ''} ${input.placeholder || ''}`.toLowerCase();
  if (type === 'password' || /password|passcode/.test(hint)) return 'password';
  if (/otp|code|pin|token|totp|2fa|verification/.test(hint)) return 'otp';
  if (type === 'email' || /email|username|phone|login|session_key/.test(hint)) return 'email';
  return 'text';
}

function toFormFields(inputs: PageInputSummary[]): FormFieldDescriptor[] {
  const fields: FormFieldDescriptor[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < inputs.length; i++) {
    const input = inputs[i];
    if (!input) continue;
    const type = (input.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'file'].includes(type)) continue;
    const kind = classifyFieldKind(input);
    const name = (input.name || input.id || `${kind}_${i + 1}`).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    fields.push({
      name,
      label: (input.label || input.placeholder || name).trim(),
      kind,
      required: true,
      ...(input.selector ? { selector: input.selector } : {}),
    });
  }
  return fields;
}

/**
 * Pure heuristic detector for Human-in-the-Loop gates.
 * Always pauses automation and hands control to the human — never solves or bypasses challenges.
 */
export function detectHitlRequirement(page: PageInspection): HitlDetectionResult {
  const combined = `${page.url}\n${page.title}\n${page.bodyText}`;

  if (CAPTCHA_PATTERN.test(combined)) {
    return {
      needed: true,
      reason: 'captcha',
      message: 'Human verification or CAPTCHA detected. Take control in the live browser view to complete it.',
      suggestedFields: [],
    };
  }

  if (TWO_FACTOR_PATTERN.test(combined)) {
    const detected = toFormFields(page.inputs);
    const suggestedFields: FormFieldDescriptor[] = detected.length
      ? detected.map((field) => ({ ...field, kind: field.kind === 'text' ? 'otp' : field.kind }))
      : [{ name: 'otp', label: 'Verification code', kind: 'otp', required: true }];
    return {
      needed: true,
      reason: 'two-factor',
      message: 'Two-factor or verification code required. Enter the code to resume.',
      suggestedFields,
    };
  }

  const hasPasswordInput = page.inputs.some((i) => (i.type || '').toLowerCase() === 'password');
  if (hasPasswordInput || (AUTH_URL_PATTERN.test(page.url) && AUTH_TEXT_PATTERN.test(combined))) {
    const detected = toFormFields(page.inputs);
    const suggestedFields: FormFieldDescriptor[] = detected.length
      ? detected
      : [
          { name: 'email', label: 'Email or username', kind: 'email', required: true },
          { name: 'password', label: 'Password', kind: 'password', required: true },
        ];
    return {
      needed: true,
      reason: 'auth-wall',
      message: 'Account login required. Sign in via the Credential Vault, form prompt, or live browser view.',
      suggestedFields,
    };
  }

  return { needed: false, suggestedFields: [] };
}
