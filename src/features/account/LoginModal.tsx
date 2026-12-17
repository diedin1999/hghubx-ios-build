import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, isMobile, type SourceAuthField } from "../../shared/api/api";
import type { User } from "../../shared/api/types";
import { useAccount, useLoginModal, useSourceState, useToast } from "../../shared/model/store";
import { sourceDisplayName } from "../../shared/model/sourceOrganization";
import { useSourceOrganization } from "../../shared/model/useSourceOrganization";
import { clearCredential, saveCredential } from "../../shared/model/accountData";
import { DialogHeader, Modal, Sheet } from "../../shared/ui/ui";
import { Button, Form, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { ILogin } from "../../shared/ui/icons";
import { formatUserError } from "../../shared/api/errorFormat";
import { N_, tr, useLocale } from "../../shared/i18n";
import AuthFormFields, { type CaptchaSlotState } from "./AuthFormFields";
import {
  extractReusableLoginFields,
  extractSubmitPayload,
  resolveAuthConfig,
  resolvePrimaryFields,
  stripPasswordFieldsForSendCode,
  validateAuthForm,
  validateSendCode,
} from "./authForm";

type RequestGuard = {
  epoch: number;
  sourceId: string;
  accountScope: string;
  lineEpoch: number;
  mode: "login" | "register";
};

export default function LoginModal() {
  const { user, setUser, accountScope } = useAccount();
  const { loginOpen, setLoginOpen } = useLoginModal();
  const { lineEpoch, activeSource } = useSourceState();
  const locale = useLocale();
  const toast = useToast();

  const authConfig = useMemo(() => {
    void locale;
    return resolveAuthConfig(activeSource);
  }, [activeSource, locale]);

  const [mode, setMode] = useState<"login" | "register">("login");
  const effectiveMode: "login" | "register" = authConfig.register.enabled ? mode : "login";
  const activeForm = effectiveMode === "login" ? authConfig.login : authConfig.register;
  const sourceId = activeSource?.id ?? "";

  const [values, setValues] = useState<Record<string, string>>({});
  const [showPasswords, setShowPasswords] = useState<Record<string, boolean>>({});
  const [captchas, setCaptchas] = useState<Record<string, CaptchaSlotState>>({});
  const [codeSending, setCodeSending] = useState<Record<string, boolean>>({});
  const [codeCooldowns, setCodeCooldowns] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [errField, setErrField] = useState<string | undefined>(undefined);

  const pending = useRef(false);
  const mounted = useRef(true);
  const requestEpoch = useRef(0);
  const captchaSeq = useRef<Record<string, number>>({});
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const context = useRef({
    sourceId,
    accountScope,
    lineEpoch,
    mode: effectiveMode,
    loginOpen,
  });
  context.current = {
    sourceId,
    accountScope,
    lineEpoch,
    mode: effectiveMode,
    loginOpen,
  };

  const idPrefix = useId();
  const errorId = useId();

  const isStale = useCallback((started: RequestGuard) => {
    const cur = context.current;
    return (
      !mounted.current ||
      !cur.loginOpen ||
      started.epoch !== requestEpoch.current ||
      started.sourceId !== cur.sourceId ||
      started.accountScope !== cur.accountScope ||
      started.lineEpoch !== cur.lineEpoch ||
      started.mode !== cur.mode
    );
  }, []);

  const captureGuard = useCallback((): RequestGuard => ({
    epoch: requestEpoch.current,
    sourceId: context.current.sourceId,
    accountScope: context.current.accountScope,
    lineEpoch: context.current.lineEpoch,
    mode: context.current.mode,
  }), []);

  const focusField = useCallback((name?: string) => {
    if (!name) return;
    const el = inputRefs.current[name];
    if (el) {
      el.focus();
    }
  }, []);

  const registerInputRef = useCallback((name: string, el: HTMLInputElement | null) => {
    if (el) inputRefs.current[name] = el;
    else delete inputRefs.current[name];
  }, []);

  const fetchCaptcha = useCallback((field: SourceAuthField) => {
    const started = captureGuard();
    const seq = (captchaSeq.current[field.name] ?? 0) + 1;
    captchaSeq.current[field.name] = seq;
    setCaptchas((prev) => ({ ...prev, [field.name]: { loading: true } }));
    void api
      .authCaptcha({
        mode: started.mode,
        field: field.name,
        purpose: field.purpose,
      })
      .then((res) => {
        if (isStale(started) || captchaSeq.current[field.name] !== seq) return;
        setCaptchas((prev) => ({
          ...prev,
          [field.name]: {
            loading: false,
            image: res.image,
            challengeId: res.challengeId,
          },
        }));
      })
      .catch((error) => {
        if (isStale(started) || captchaSeq.current[field.name] !== seq) return;
        setCaptchas((prev) => ({
          ...prev,
          [field.name]: {
            loading: false,
            error: formatUserError(error, N_("account.captchaLoadFailed")),
          },
        }));
      });
  }, [captureGuard, isStale]);

  const activeFormRef = useRef(activeForm);
  activeFormRef.current = activeForm;
  const prevFormKeyRef = useRef<string>("closed");

  useEffect(() => {
    mounted.current = true;
    const invalidate = () => {
      // Only invalidate in-flight requests synchronously; captcha refetch happens post-commit
      // once store.tsx has bumped lineEpoch so captureGuard() records the new lineEpoch.
      requestEpoch.current++;
      captchaSeq.current = {};
      setCodeSending({});
      setCodeCooldowns({});
    };
    window.addEventListener("hg:line-changed", invalidate);
    window.addEventListener("hg:proxy-changed", invalidate);
    window.addEventListener("hg:source-changed", invalidate);
    return () => {
      mounted.current = false;
      window.removeEventListener("hg:line-changed", invalidate);
      window.removeEventListener("hg:proxy-changed", invalidate);
      window.removeEventListener("hg:source-changed", invalidate);
    };
  }, []);

  useEffect(() => {
    if (!authConfig.register.enabled && mode !== "login") {
      setMode("login");
    }
  }, [authConfig.register.enabled, mode]);

  useEffect(() => {
    const form = activeFormRef.current;
    const nextKey = loginOpen ? `${sourceId}:${effectiveMode}` : "closed";
    const keyChanged = prevFormKeyRef.current !== nextKey;
    prevFormKeyRef.current = nextKey;

    requestEpoch.current++;
    captchaSeq.current = {};
    setCaptchas({});
    setCodeSending({});
    setCodeCooldowns({});
    setErr("");
    setErrField(undefined);

    if (!loginOpen) {
      setShowPasswords({});
      setValues({});
      return () => {
        requestEpoch.current++;
      };
    }

    if (keyChanged) {
      setShowPasswords({});
      const nextValues: Record<string, string> = {};
      if (effectiveMode === "login" && user?.username) {
        const { identifierField } = resolvePrimaryFields(form);
        if (identifierField) nextValues[identifierField] = user.username;
      }
      setValues(nextValues);
    } else {
      // Same open form after lineEpoch/proxy change: preserve typed credentials while clearing ephemeral challenges.
      setValues((prev) => {
        const next = { ...prev };
        for (const field of form.fields) {
          if (field.type === "captcha" || field.type === "code") {
            next[field.name] = "";
          }
        }
        return next;
      });
    }

    for (const field of form.fields) {
      if (field.type === "captcha") {
        fetchCaptcha(field);
      }
    }
    return () => {
      requestEpoch.current++;
    };
  }, [loginOpen, sourceId, effectiveMode, lineEpoch, user?.username, fetchCaptcha]);

  const hasActiveCooldown = Object.values(codeCooldowns).some((secs) => secs > 0);
  useEffect(() => {
    if (!hasActiveCooldown) return;
    const timer = window.setInterval(() => {
      setCodeCooldowns((prev) => {
        let changed = false;
        const next: Record<string, number> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (v > 1) {
            next[k] = v - 1;
            changed = true;
          } else if (v > 0) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveCooldown]);

  const challengeMap = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [name, slot] of Object.entries(captchas)) {
      if (slot.challengeId) out[name] = slot.challengeId;
    }
    return out;
  }, [captchas]);

  const loadedCaptchaImages = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [name, slot] of Object.entries(captchas)) {
      if (slot.image) out[name] = slot.image;
    }
    return out;
  }, [captchas]);

  const sourceOrganization = useSourceOrganization();
  const sourceName = activeSource ? sourceDisplayName(activeSource, sourceOrganization).trim() : "";
  const title =
    effectiveMode === "login"
      ? (sourceName ? tr("account.signInToSource", sourceName) : tr("account.signInToHghubx"))
      : (sourceName ? tr("account.createSourceAccount", sourceName) : tr("account.createHghubxAccount"));

  const close = () => {
    if (pending.current) return;
    setLoginOpen(false);
  };

  const handleFieldChange = useCallback((name: string, value: string) => {
    setValues((prev) => ({ ...prev, [name]: value }));
    setErr((prevErr) => (prevErr ? "" : prevErr));
    setErrField((prevField) => (prevField === name ? undefined : prevField));
  }, []);

  const handleTogglePassword = useCallback((name: string) => {
    setShowPasswords((prev) => ({ ...prev, [name]: !prev[name] }));
  }, []);

  const handleRefreshCaptcha = useCallback((field: SourceAuthField) => {
    setValues((prev) => ({ ...prev, [field.name]: "" }));
    fetchCaptcha(field);
  }, [fetchCaptcha]);

  const handleSendCode = useCallback(async (codeField: SourceAuthField) => {
    if (pending.current || codeSending[codeField.name] || (codeCooldowns[codeField.name] ?? 0) > 0) return;
    const issue = validateSendCode(activeForm, codeField, values, challengeMap, loadedCaptchaImages);
    if (issue) {
      setErr(issue.error);
      setErrField(issue.field);
      focusField(issue.field);
      return;
    }
    const target = (values[codeField.targetField ?? ""] ?? "").trim();
    const safeFields = stripPasswordFieldsForSendCode(activeForm, values);
    const started = captureGuard();
    setErr("");
    setErrField(undefined);
    setCodeSending((prev) => ({ ...prev, [codeField.name]: true }));
    try {
      const res = await api.authSendCode({
        mode: started.mode,
        field: codeField.name,
        target,
        purpose: codeField.purpose,
        fields: safeFields,
        challenges: challengeMap,
      });
      if (isStale(started)) return;
      const cooldown = res.cooldownSecs || codeField.cooldownSecs || 60;
      setCodeCooldowns((prev) => ({ ...prev, [codeField.name]: cooldown }));
      toast(res.message || tr("account.codeSent"), "ok");
      focusField(codeField.name);
    } catch (error) {
      if (isStale(started)) return;
      setErr(formatUserError(error, N_("account.actionFailedPleaseRetry")));
      setErrField(codeField.name);
      // Refresh any preceding captcha so a consumed challenge is replaced automatically.
      const codeIdx = activeForm.fields.findIndex((f) => f.name === codeField.name);
      for (let i = 0; i < codeIdx; i++) {
        const prev = activeForm.fields[i];
        if (prev.type === "captcha") {
          setValues((curr) => ({ ...curr, [prev.name]: "" }));
          fetchCaptcha(prev);
        }
      }
    } finally {
      if (!isStale(started)) {
        setCodeSending((prev) => ({ ...prev, [codeField.name]: false }));
      }
    }
  }, [activeForm, captureGuard, challengeMap, codeCooldowns, codeSending, fetchCaptcha, focusField, isStale, loadedCaptchaImages, toast, values]);

  const submit = async () => {
    // A ref locks synchronously: two submit events can arrive before React paints disabled.
    if (pending.current) return;
    const issue = validateAuthForm(activeForm, values, challengeMap, loadedCaptchaImages);
    if (issue) {
      setErr(issue.error);
      setErrField(issue.field);
      focusField(issue.field);
      return;
    }
    const payload = extractSubmitPayload(activeForm, values, challengeMap);
    pending.current = true;
    setBusy(true);
    setErr("");
    setErrField(undefined);
    const started = captureGuard();
    try {
      const submitSourceId = started.sourceId.trim();
      const baseExtra = payload.hasCustomPayload
        ? { fields: payload.fields, challenges: payload.challenges }
        : undefined;
      const loginExtra = baseExtra || submitSourceId
        ? { ...baseExtra, ...(submitSourceId ? { sourceId: submitSourceId } : {}) }
        : undefined;
      const result = effectiveMode === "login"
        ? await api.login(payload.username, payload.password, undefined, loginExtra)
        : await api.register(payload.username, payload.password, payload.email, baseExtra);
      if (!mounted.current) return;
      if (isStale(started)) {
        setErr(tr("account.accountOrLineChangedPleaseSign"));
        return;
      }
      const reusableFields = authConfig.canSilentRelogin
        ? extractReusableLoginFields(authConfig.login, activeForm, values)
        : undefined;
      if (
        authConfig.canSilentRelogin &&
        payload.username &&
        payload.password &&
        (!authConfig.login.isCustom || Boolean(reusableFields))
      ) {
        saveCredential(
          payload.username,
          payload.password,
          result.user.id,
          result.origin,
          reusableFields,
          submitSourceId || undefined,
        );
      } else {
        clearCredential(submitSourceId || undefined, result.origin);
      }
      setUser(result.user as User, result.origin);
      setValues({});
      setLoginOpen(false);
      toast(
        effectiveMode === "login"
          ? tr("account.welcomeBack", result.user?.nickname || payload.username)
          : tr("account.accountCreated"),
        "ok",
      );
    } catch (error) {
      if (mounted.current && !isStale(started)) {
        setErr(formatUserError(error, N_("account.actionFailedPleaseRetry")));
        setErrField(undefined);
        const captchaFields = activeForm.fields.filter((f) => f.type === "captcha");
        if (captchaFields.length > 0) {
          setValues((prev) => {
            const next = { ...prev };
            for (const f of captchaFields) next[f.name] = "";
            return next;
          });
          for (const f of captchaFields) fetchCaptcha(f);
        }
      }
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const submitLabel = busy
    ? tr("account.processing")
    : activeForm.submitLabel || (effectiveMode === "login" ? tr("account.signIn2") : tr("account.createAccount"));

  const content = (
    <div className="flex flex-col min-h-0">
      <DialogHeader
        leading={<span className="ios-setting-icon" aria-hidden="true"><ILogin size={18} /></span>}
        title={title}
        onClose={close}
        closeLabel={tr("account.closeLogin")}
        closeDisabled={busy}
      />
      <div className="ios-auth !pt-4">
        {activeForm.notice && <p className="ios-description !mt-0">{activeForm.notice}</p>}
        {authConfig.register.enabled && (
          <SegmentedControl
            className="ios-auth-tabs"
            aria-label={tr("account.accountActions")}
            activeIndex={effectiveMode === "login" ? 0 : 1}
          >
            {([["login", tr("account.signIn2")], ["register", tr("account.signUp")]] as const).map(([key, label]) => (
              <Button
                key={key}
                disabled={busy}
                aria-pressed={effectiveMode === key}
                onClick={() => {
                  if (!pending.current && effectiveMode !== key) {
                    setMode(key);
                  }
                }}
              >
                {label}
              </Button>
            ))}
          </SegmentedControl>
        )}
        <Form
          noValidate
          className="ios-auth-form"
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <AuthFormFields
            idPrefix={idPrefix}
            mode={effectiveMode}
            fields={activeForm.fields}
            values={values}
            onChange={handleFieldChange}
            showPasswords={showPasswords}
            onTogglePassword={handleTogglePassword}
            captchas={captchas}
            onRefreshCaptcha={handleRefreshCaptcha}
            codeSending={codeSending}
            codeCooldowns={codeCooldowns}
            onSendCode={(field) => { void handleSendCode(field); }}
            busy={busy}
            errorField={errField}
            hasFormError={Boolean(err)}
            errorId={errorId}
            registerInputRef={registerInputRef}
          />
          {err && <p id={errorId} role="alert" className="ios-field-error">{err}</p>}
          <Button
            variant="primary"
            className="ios-auth-submit"
            type="submit"
            disabled={busy || activeForm.hasRequiredTurnstile}
          >
            {busy && <Loader className="size-5" />}
            {submitLabel}
          </Button>
        </Form>
        <p className="ios-description ios-auth-note">{tr("account.signInIsBoundToThe")}</p>
      </div>
    </div>
  );
  return isMobile
    ? <Sheet open={loginOpen} onClose={close} label={title} avoidNativeKeyboard dismissible={!busy}>{content}</Sheet>
    : <Modal open={loginOpen} onClose={close} label={title} width={440} dismissible={!busy}>{content}</Modal>;
}
