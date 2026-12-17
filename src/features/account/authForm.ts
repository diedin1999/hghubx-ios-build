import {
  canSilentReloginForSource,
  resolveAccountFeatures,
  type InstalledSourceSummary,
  type ResolvedAccountFeatures,
  type SourceAuthField,
  type SourceAuthFormConfig,
} from "../../shared/api/api";
import { tr } from "../../shared/i18n";

export type { ResolvedAccountFeatures };
export { resolveAccountFeatures };

export type ResolvedAuthForm = {
  enabled: boolean;
  isCustom: boolean;
  fields: SourceAuthField[];
  submitLabel?: string;
  notice?: string;
  hasTurnstile: boolean;
  hasRequiredTurnstile: boolean;
};

export type ResolvedAuthConfig = {
  login: ResolvedAuthForm;
  register: ResolvedAuthForm;
  features: ResolvedAccountFeatures;
  canSilentRelogin: boolean;
};

export type AuthValidationIssue = {
  field?: string;
  error: string;
};

export type ExtractedSubmitPayload = {
  username: string;
  password: string;
  email: string;
  fields: Record<string, string>;
  challenges: Record<string, string>;
  hasCustomPayload: boolean;
};

function defaultLoginFields(): SourceAuthField[] {
  return [
    {
      name: "username",
      type: "text",
      label: tr("account.username"),
      placeholder: tr("account.enterUsername"),
      required: true,
      autoComplete: "username",
    },
    {
      name: "password",
      type: "password",
      label: tr("account.password"),
      placeholder: tr("account.enterPassword"),
      required: true,
      autoComplete: "current-password",
    },
  ];
}

function defaultRegisterFields(): SourceAuthField[] {
  return [
    {
      name: "username",
      type: "text",
      label: tr("account.username"),
      placeholder: tr("account.enterUsername"),
      required: true,
      autoComplete: "username",
    },
    {
      name: "password",
      type: "password",
      label: tr("account.password"),
      placeholder: tr("account.enterPassword"),
      required: true,
      autoComplete: "new-password",
    },
    {
      name: "email",
      type: "email",
      label: tr("account.email"),
      placeholder: tr("account.forAccountRecoveryContact"),
      required: false,
      autoComplete: "email",
    },
  ];
}

function resolveForm(
  raw: SourceAuthFormConfig | undefined,
  fallbackFields: () => SourceAuthField[],
  allowDisable: boolean,
): ResolvedAuthForm {
  const enabled = allowDisable ? raw?.enabled !== false : true;
  const isCustom = Boolean(raw?.fields && raw.fields.length > 0);
  const fields = isCustom ? raw!.fields! : fallbackFields();
  const hasTurnstile = fields.some((f) => f.type === "turnstile");
  const hasRequiredTurnstile = fields.some((f) => f.type === "turnstile" && f.required !== false);
  return {
    enabled,
    isCustom,
    fields,
    submitLabel: raw?.submitLabel?.trim() || undefined,
    notice: raw?.notice?.trim() || undefined,
    hasTurnstile,
    hasRequiredTurnstile,
  };
}

export function resolveAuthConfig(source: InstalledSourceSummary | null): ResolvedAuthConfig {
  const cfg = source?.account;
  return {
    login: resolveForm(cfg?.login, defaultLoginFields, false),
    register: resolveForm(cfg?.register, defaultRegisterFields, true),
    features: resolveAccountFeatures(source),
    canSilentRelogin: canSilentReloginForSource(source),
  };
}

export function resolvePrimaryFields(form: ResolvedAuthForm): {
  identifierField: string | null;
  passwordField: string | null;
  emailField: string | null;
} {
  const fields = form.fields;
  const identifierField =
    fields.find((f) => f.name === "username" && f.type !== "password" && f.type !== "turnstile")?.name
    ?? fields.find((f) => f.type === "email")?.name
    ?? fields.find((f) => f.type === "tel")?.name
    ?? fields.find((f) => f.type === "text")?.name
    ?? null;
  const passwordField =
    fields.find((f) => f.name === "password" && f.type === "password")?.name
    ?? fields.find((f) => f.type === "password" && !f.confirmOf)?.name
    ?? null;
  const emailField =
    fields.find((f) => f.name === "email")?.name
    ?? fields.find((f) => f.type === "email")?.name
    ?? null;
  return { identifierField, passwordField, emailField };
}

function normalizedFieldValue(field: SourceAuthField, values: Record<string, string>): string {
  const raw = values[field.name] ?? "";
  return field.type === "password" ? raw : raw.trim();
}

export function extractSubmitPayload(
  form: ResolvedAuthForm,
  values: Record<string, string>,
  challenges: Record<string, string>,
): ExtractedSubmitPayload {
  const fields: Record<string, string> = {};
  const activeChallenges: Record<string, string> = {};
  for (const field of form.fields) {
    if (field.type === "turnstile") continue;
    fields[field.name] = normalizedFieldValue(field, values);
    if (field.type === "captcha") {
      const cid = challenges[field.name]?.trim();
      if (cid) activeChallenges[field.name] = cid;
    }
  }
  const primary = resolvePrimaryFields(form);
  const username = primary.identifierField ? (fields[primary.identifierField] ?? "") : "";
  const password = primary.passwordField ? (fields[primary.passwordField] ?? "") : "";
  const email = primary.emailField ? (fields[primary.emailField] ?? "") : "";
  const hasCustomPayload = form.isCustom || Object.keys(activeChallenges).length > 0;
  return {
    username,
    password,
    email,
    fields,
    challenges: activeChallenges,
    hasCustomPayload,
  };
}

export function extractReusableLoginFields(
  loginForm: ResolvedAuthForm,
  submittedForm: ResolvedAuthForm,
  values: Record<string, string>,
): Record<string, string> | undefined {
  if (!loginForm.isCustom) return undefined;
  const loginPrimary = resolvePrimaryFields(loginForm);
  const submittedPrimary = resolvePrimaryFields(submittedForm);
  const submittedValues: Record<string, string> = {};
  for (const field of submittedForm.fields) {
    if (field.type === "turnstile") continue;
    submittedValues[field.name] = normalizedFieldValue(field, values);
  }
  const out: Record<string, string> = {};
  for (const field of loginForm.fields) {
    if (field.type === "code" || field.type === "captcha" || field.type === "turnstile") {
      return undefined;
    }
    let resolved: string | undefined;
    if (Object.prototype.hasOwnProperty.call(submittedValues, field.name)) {
      resolved = submittedValues[field.name];
    } else if (field.name === loginPrimary.passwordField && submittedPrimary.passwordField) {
      resolved = submittedValues[submittedPrimary.passwordField];
    } else if (field.name === loginPrimary.emailField && submittedPrimary.emailField) {
      resolved = submittedValues[submittedPrimary.emailField];
    } else if (field.name === loginPrimary.identifierField && submittedPrimary.identifierField) {
      resolved = submittedValues[submittedPrimary.identifierField];
    }
    if (resolved === undefined || resolved === "") {
      if (field.required !== false) return undefined;
      continue;
    }
    out[field.name] = resolved;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateSingleField(
  field: SourceAuthField,
  values: Record<string, string>,
  options?: { forceRequired?: boolean; loadedCaptchaImages?: Record<string, string> },
): string | null {
  if (field.type === "turnstile") {
    return field.required !== false ? tr("account.turnstileNotSupportedYet") : null;
  }
  const value = normalizedFieldValue(field, values);
  const required = options?.forceRequired || field.required !== false;
  if (required && !value) {
    return tr("account.fieldRequired", field.label);
  }
  if (!value) return null;
  if (field.type === "email" && !BASIC_EMAIL_RE.test(value)) {
    return tr("account.invalidEmail");
  }
  const len = Array.from(value).length;
  if (field.minLength !== undefined && len < field.minLength) {
    return tr("account.fieldTooShort", field.label, field.minLength);
  }
  if (field.maxLength !== undefined && len > field.maxLength) {
    return tr("account.fieldTooLong", field.label, field.maxLength);
  }
  if (field.type === "password" && field.confirmOf) {
    const targetVal = values[field.confirmOf] ?? "";
    if (value !== targetVal) {
      return tr("account.passwordsDoNotMatch");
    }
  }
  if (field.type === "captcha" && options?.loadedCaptchaImages && !options.loadedCaptchaImages[field.name]) {
    return tr("account.captchaNotReady");
  }
  return null;
}

export function validateAuthForm(
  form: ResolvedAuthForm,
  values: Record<string, string>,
  _challenges: Record<string, string>,
  loadedCaptchaImages?: Record<string, string>,
): AuthValidationIssue | null {
  for (const field of form.fields) {
    const error = validateSingleField(field, values, { loadedCaptchaImages });
    if (error) return { field: field.name, error };
  }
  return null;
}

export function validateSendCode(
  form: ResolvedAuthForm,
  codeField: SourceAuthField,
  values: Record<string, string>,
  _challenges: Record<string, string>,
  loadedCaptchaImages?: Record<string, string>,
): AuthValidationIssue | null {
  const targetName = codeField.targetField;
  if (targetName) {
    const targetField = form.fields.find((f) => f.name === targetName);
    if (targetField) {
      const targetErr = validateSingleField(targetField, values, { forceRequired: true });
      if (targetErr) return { field: targetField.name, error: targetErr };
    }
  }
  const codeIndex = form.fields.findIndex((f) => f.name === codeField.name);
  if (codeIndex > 0) {
    for (let i = 0; i < codeIndex; i++) {
      const prev = form.fields[i];
      if (prev.type !== "captcha" || prev.required === false) continue;
      const err = validateSingleField(prev, values, { loadedCaptchaImages });
      if (err) return { field: prev.name, error: err };
    }
  }
  return null;
}

function isPasswordLikeKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.includes("password") || lower.includes("passwd") || lower.includes("pwd");
}

export function stripPasswordFieldsForSendCode(
  form: ResolvedAuthForm,
  values: Record<string, string>,
): Record<string, string> {
  const declaredPasswords = new Set(
    form.fields.filter((f) => f.type === "password").map((f) => f.name),
  );
  const out: Record<string, string> = {};
  for (const field of form.fields) {
    if (field.type === "password" || field.type === "turnstile") continue;
    if (declaredPasswords.has(field.name) || isPasswordLikeKey(field.name)) continue;
    const val = (values[field.name] ?? "").trim();
    if (val) out[field.name] = val;
  }
  return out;
}
