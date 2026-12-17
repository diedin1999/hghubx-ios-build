import { Children, forwardRef, type ButtonHTMLAttributes, type CSSProperties, type FormHTMLAttributes, type HTMLAttributes, type ImgHTMLAttributes, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "../../lib/cn";
import { tr } from "../../i18n";
import { isAndroidMd3Supported } from "../../lib/dynamicColor";

function hasClassToken(cls: string, token: string): boolean {
  const len = token.length;
  let idx = cls.indexOf(token);
  while (idx !== -1) {
    const beforeOk = idx === 0 || cls.charCodeAt(idx - 1) <= 32;
    const afterIdx = idx + len;
    const afterOk = afterIdx === cls.length || cls.charCodeAt(afterIdx) <= 32;
    if (beforeOk && afterOk) return true;
    idx = cls.indexOf(token, afterIdx);
  }
  return false;
}

function isCardButtonClass(cls: string): boolean {
  if (!cls || !cls.includes("ios-")) return false;
  return (
    cls.includes("ios-poster")
    || cls.includes("ios-row-card")
    || cls.includes("ios-rank-row")
    || cls.includes("ios-account-card")
    || cls.includes("ios-collection-link")
    || cls.includes("ios-topic-card")
  );
}

function isNoRippleClass(cls: string): boolean {
  if (!cls || (!cls.includes("ios-") && !cls.includes("win-"))) return false;
  return (
    hasClassToken(cls, "ios-switch")
    || hasClassToken(cls, "ios-overlay-backdrop")
    || hasClassToken(cls, "ios-mobile-nav-item")
    || hasClassToken(cls, "win-caption-tool")
    || hasClassToken(cls, "ios-poster")
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
};
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  children, className = "", type = "button", variant, disabled, ...props
}, ref) {
  const intent = variant ?? (className && (hasClassToken(className, "bg-primary") || hasClassToken(className, "brand-grad")) ? "primary" : "ghost");
  const card = (props.style?.paddingTop !== undefined || props.style?.aspectRatio !== undefined) || isCardButtonClass(className);
  // MdRipple.tsx already gates pointerdown on html.theme-md3, so avoid a per-button store subscription.
  const ripple = isAndroidMd3Supported() && props.role !== "switch" && !isNoRippleClass(className);
  return <button {...props} ref={ref} type={type} disabled={disabled}
    data-ui="button" data-variant={intent} data-explicit-variant={variant || undefined} data-card={card || undefined}
    data-md3-ripple={ripple ? "1" : undefined}
    className={cn("ios-button", `ios-button-${intent}`, className)}>
    {children}
  </button>;
});

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...props }, ref) {
  return <input {...props} ref={ref} aria-label={props["aria-label"] ?? props.placeholder}
    data-ui={props.type === "range" ? "range" : "input"}
    className={cn(props.type === "range" ? "ios-range" : "ios-input", className)} />;
});
export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea({ className, ...props }, ref) {
  return <textarea {...props} ref={ref} aria-label={props["aria-label"] ?? props.placeholder} data-ui="textarea" className={cn("ios-input ios-textarea", className)} />;
});
export const Surface = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function Surface({ children, className, ...props }, ref) {
  return <div {...props} ref={ref} className={cn("ios-surface", className)} data-ui="surface">
    {children}
  </div>;
});
type SegmentedStyle = CSSProperties & { "--segment-count": number; "--segment-index": number };
export function SegmentedControl({ children, className, style, activeIndex, ...props }: HTMLAttributes<HTMLDivElement> & { activeIndex: number }) {
  const segments = Children.toArray(children);
  const count = Math.max(segments.length, 1);
  const index = Math.max(0, Math.min(activeIndex, count - 1));
  const empty = activeIndex < 0;
  /* The selected index lives here so segment count and indicator travel cannot drift apart. */
  /* Keep rendered segment children untouched for focus and accessibility order. */
  const segmentStyle = { ...style, "--segment-count": count, "--segment-index": index } as SegmentedStyle;
  return <div {...props} style={segmentStyle} data-empty={empty || undefined} className={cn("ios-segmented", className)} role={props.role ?? "group"} aria-label={props["aria-label"] ?? tr("shared.switchContent")}>
    <span className="ios-segmented-indicator" aria-hidden="true" />
    <span className="ios-segmented-items">{segments}</span>
  </div>;
}

export const Form = forwardRef<HTMLFormElement, FormHTMLAttributes<HTMLFormElement>>(function Form({ children, className, ...props }, ref) {
  return <form {...props} ref={ref} className={cn("ios-form", className)}>
    {children}
  </form>;
});

export const Image = forwardRef<HTMLImageElement, ImgHTMLAttributes<HTMLImageElement>>(function Image({ alt = "", decoding = "async", loading = "lazy", fetchPriority, ...props }, ref) {
  return <img {...props} ref={ref} alt={alt} decoding={decoding} loading={loading} fetchPriority={fetchPriority ?? (loading === "eager" ? "high" : "auto")} data-ui="image" />;
});
