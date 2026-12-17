import { isMobile, type SourceAuthField } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { Button, Input } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { IEye, IEyeOff, IInfo, IRefresh } from "../../shared/ui/icons";

export type CaptchaSlotState = {
  loading: boolean;
  image?: string;
  challengeId?: string;
  error?: string;
};

export type AuthFormFieldsProps = {
  idPrefix: string;
  mode: "login" | "register";
  fields: readonly SourceAuthField[];
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
  showPasswords: Record<string, boolean>;
  onTogglePassword: (name: string) => void;
  captchas: Record<string, CaptchaSlotState>;
  onRefreshCaptcha: (field: SourceAuthField) => void;
  codeSending: Record<string, boolean>;
  codeCooldowns: Record<string, number>;
  onSendCode: (field: SourceAuthField) => void;
  busy: boolean;
  errorField?: string;
  hasFormError: boolean;
  errorId: string;
  registerInputRef: (name: string, el: HTMLInputElement | null) => void;
};

const SAFE_RASTER_DATA_URI = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function defaultPlaceholder(field: SourceAuthField): string | undefined {
  if (field.placeholder) return field.placeholder;
  switch (field.type) {
    case "email":
      return tr("account.enterEmail");
    case "tel":
      return tr("account.enterPhone");
    case "password":
      return tr("account.enterPassword");
    case "code":
      return tr("account.enterVerificationCode");
    case "captcha":
      return tr("account.enterCaptcha");
    default:
      return undefined;
  }
}

function defaultAutoComplete(field: SourceAuthField, mode: "login" | "register"): string {
  if (field.autoComplete) return field.autoComplete;
  switch (field.type) {
    case "email":
      return mode === "login" ? "username" : "email";
    case "tel":
      return "tel";
    case "password":
      return mode === "login" ? "current-password" : "new-password";
    case "code":
      return "one-time-code";
    case "captcha":
      return "off";
    default:
      return field.name === "username" ? "username" : "off";
  }
}

export default function AuthFormFields({
  idPrefix,
  mode,
  fields,
  values,
  onChange,
  showPasswords,
  onTogglePassword,
  captchas,
  onRefreshCaptcha,
  codeSending,
  codeCooldowns,
  onSendCode,
  busy,
  errorField,
  hasFormError,
  errorId,
  registerInputRef,
}: AuthFormFieldsProps) {
  const interactiveFields = fields.filter((f) => f.type !== "turnstile");
  const firstInteractiveName = interactiveFields[0]?.name;
  const lastInteractiveName = interactiveFields[interactiveFields.length - 1]?.name;

  return (
    <>
      {fields.map((field) => {
        const inputId = `${idPrefix}-${field.name}`;
        const hintId = field.hint ? `${inputId}-hint` : undefined;
        const isInvalid = Boolean(errorField ? errorField === field.name : hasFormError);
        const describedBy = [hintId, isInvalid ? errorId : undefined].filter(Boolean).join(" ") || undefined;
        const optionalBadge = field.required === false ? <small>{tr("account.optional")}</small> : null;

        if (field.type === "turnstile") {
          return (
            <div key={field.name} className="ios-field" data-auth-field={field.name} data-auth-field-type="turnstile">
              <span className="ios-field-label">
                {field.label}
                {optionalBadge}
              </span>
              {field.hint && <p id={hintId} className="ios-field-hint">{field.hint}</p>}
              <div className="ios-auth-turnstile-notice" role="status" aria-describedby={hintId}>
                <IInfo size={16} className="shrink-0 mt-0.5 text-mut" aria-hidden="true" />
                <span>{tr("account.turnstileNotSupportedYet")}</span>
              </div>
            </div>
          );
        }

        const value = values[field.name] ?? "";
        const isFirst = field.name === firstInteractiveName;
        const isLast = field.name === lastInteractiveName;
        const placeholder = defaultPlaceholder(field);
        const autoComplete = defaultAutoComplete(field, mode);
        const enterKeyHint = isLast ? "done" : "next";

        if (field.type === "password") {
          const shown = Boolean(showPasswords[field.name]);
          return (
            <div key={field.name} className="ios-field" data-auth-field={field.name} data-auth-field-type="password">
              <label htmlFor={inputId} className="ios-field-label">
                {field.label}
                {optionalBadge}
              </label>
              {field.hint && <p id={hintId} className="ios-field-hint">{field.hint}</p>}
              <div className="relative">
                <Input
                  ref={(el) => registerInputRef(field.name, el)}
                  id={inputId}
                  name={field.name}
                  type={shown ? "text" : "password"}
                  autoComplete={autoComplete}
                  enterKeyHint={enterKeyHint}
                  data-autofocus={isFirst ? "" : undefined}
                  readOnly={busy}
                  maxLength={field.maxLength}
                  style={{ paddingRight: isMobile ? 56 : 42 }}
                  placeholder={placeholder}
                  value={value}
                  onChange={(event) => onChange(field.name, event.target.value)}
                  aria-label={field.label}
                  aria-invalid={isInvalid}
                  aria-describedby={describedBy}
                />
                <Button
                  type="button"
                  className={
                    isMobile
                      ? "absolute right-1 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-11 h-11 min-w-11 min-h-11 p-0 border-0 rounded-full bg-transparent shadow-none text-mut hover:text-on"
                      : "absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-8 h-8 min-w-8 min-h-8 rounded-lg border-0 bg-transparent shadow-none text-mut hover:bg-[var(--p-hover)] hover:text-on"
                  }
                  aria-label={shown ? tr("account.hidePassword") : tr("account.showPassword")}
                  aria-pressed={shown}
                  disabled={busy}
                  onClick={() => onTogglePassword(field.name)}
                >
                  {shown ? <IEyeOff size={isMobile ? 20 : 16} /> : <IEye size={isMobile ? 20 : 16} />}
                </Button>
              </div>
            </div>
          );
        }

        if (field.type === "code") {
          const sending = Boolean(codeSending[field.name]);
          const cooldown = codeCooldowns[field.name] ?? 0;
          const targetField = field.targetField ? fields.find((f) => f.name === field.targetField) : undefined;
          const inputMode = targetField?.type === "tel" ? "numeric" : undefined;
          return (
            <div key={field.name} className="ios-field" data-auth-field={field.name} data-auth-field-type="code">
              <label htmlFor={inputId} className="ios-field-label">
                {field.label}
                {optionalBadge}
              </label>
              {field.hint && <p id={hintId} className="ios-field-hint">{field.hint}</p>}
              <div className="ios-auth-inline">
                <Input
                  ref={(el) => registerInputRef(field.name, el)}
                  id={inputId}
                  name={field.name}
                  type="text"
                  inputMode={inputMode}
                  autoComplete={autoComplete}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint={enterKeyHint}
                  data-autofocus={isFirst ? "" : undefined}
                  readOnly={busy}
                  maxLength={field.maxLength}
                  placeholder={placeholder}
                  value={value}
                  onChange={(event) => onChange(field.name, event.target.value)}
                  aria-label={field.label}
                  aria-invalid={isInvalid}
                  aria-describedby={describedBy}
                />
                <Button
                  type="button"
                  className="ios-auth-code-btn"
                  data-auth-send-code={field.name}
                  disabled={busy || sending || cooldown > 0}
                  onClick={() => onSendCode(field)}
                >
                  {sending && <Loader className="size-4" />}
                  <span>
                    {sending
                      ? tr("account.sendingCode")
                      : cooldown > 0
                        ? tr("account.resendCodeAfter", cooldown)
                        : field.sendLabel || tr("account.sendCode")}
                  </span>
                </Button>
              </div>
            </div>
          );
        }

        if (field.type === "captcha") {
          const cap = captchas[field.name];
          const safeImage = cap?.image && SAFE_RASTER_DATA_URI.test(cap.image) ? cap.image : "";
          return (
            <div key={field.name} className="ios-field" data-auth-field={field.name} data-auth-field-type="captcha">
              <label htmlFor={inputId} className="ios-field-label">
                {field.label}
                {optionalBadge}
              </label>
              {field.hint && <p id={hintId} className="ios-field-hint">{field.hint}</p>}
              <div className="ios-auth-inline">
                <Input
                  ref={(el) => registerInputRef(field.name, el)}
                  id={inputId}
                  name={field.name}
                  type="text"
                  autoComplete={autoComplete}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint={enterKeyHint}
                  data-autofocus={isFirst ? "" : undefined}
                  readOnly={busy}
                  maxLength={field.maxLength}
                  placeholder={placeholder}
                  value={value}
                  onChange={(event) => onChange(field.name, event.target.value)}
                  aria-label={field.label}
                  aria-invalid={isInvalid}
                  aria-describedby={describedBy}
                />
                <Button
                  type="button"
                  className="ios-auth-captcha-btn"
                  data-auth-captcha-refresh={field.name}
                  aria-label={tr("account.captchaRefresh")}
                  title={tr("account.captchaRefresh")}
                  disabled={busy || Boolean(cap?.loading)}
                  onClick={() => onRefreshCaptcha(field)}
                >
                  {cap?.loading ? (
                    <>
                      <Loader className="size-4" />
                      <span>{tr("account.captchaLoading")}</span>
                    </>
                  ) : safeImage ? (
                    <img
                      src={safeImage}
                      alt={field.label}
                      className="ios-auth-captcha-img"
                      decoding="async"
                    />
                  ) : (
                    <>
                      <IRefresh size={14} aria-hidden="true" />
                      <span>{tr("account.captchaLoadFailed")}</span>
                    </>
                  )}
                </Button>
              </div>
            </div>
          );
        }

        const inputType = field.type === "email" ? "email" : field.type === "tel" ? "tel" : "text";
        const inputMode = field.type === "email" ? "email" : field.type === "tel" ? "tel" : undefined;
        return (
          <div key={field.name} className="ios-field" data-auth-field={field.name} data-auth-field-type={field.type}>
            <label htmlFor={inputId} className="ios-field-label">
              {field.label}
              {optionalBadge}
            </label>
            {field.hint && <p id={hintId} className="ios-field-hint">{field.hint}</p>}
            <Input
              ref={(el) => registerInputRef(field.name, el)}
              id={inputId}
              name={field.name}
              type={inputType}
              inputMode={inputMode}
              autoComplete={autoComplete}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint={enterKeyHint}
              data-autofocus={isFirst ? "" : undefined}
              readOnly={busy}
              maxLength={field.maxLength}
              placeholder={placeholder}
              value={value}
              onChange={(event) => onChange(field.name, event.target.value)}
              aria-label={field.label}
              aria-invalid={isInvalid}
              aria-describedby={describedBy}
            />
          </div>
        );
      })}
    </>
  );
}
