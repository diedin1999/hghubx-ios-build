import { forwardRef, useRef, type InputHTMLAttributes } from "react";
import { tr } from "../i18n";
import { cn } from "../lib/cn";
import { IClose, ISearch } from "./icons";
import { Button, Input } from "./ios/controls";

type LocalSearchInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> & {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  clearLabel?: string;
};

/** Compact local filter input used by Settings, Profile, Tags, and Authors without remote fetches. */
export const LocalSearchInput = forwardRef<HTMLInputElement, LocalSearchInputProps>(function LocalSearchInput(
  { value, onChange, placeholder, ariaLabel, clearLabel, className, onKeyDown, ...props },
  forwardedRef,
) {
  const innerRef = useRef<HTMLInputElement | null>(null);
  const assignRef = (node: HTMLInputElement | null) => {
    innerRef.current = node;
    if (typeof forwardedRef === "function") forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  };

  return (
    <div className={cn("ios-inline-search", value && "has-value", className)}>
      <ISearch size={16} className="ios-inline-search-icon" />
      <Input
        {...props}
        ref={assignRef}
        type="text"
        enterKeyHint="search"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        value={value}
        aria-label={ariaLabel ?? placeholder}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented) return;
          if (event.key === "Escape" && value) {
            event.preventDefault();
            event.stopPropagation();
            event.nativeEvent.stopPropagation();
            onChange("");
          }
        }}
        className="ios-inline-search-input"
      />
      {value && (
        <Button
          type="button"
          aria-label={clearLabel ?? tr("common.clearSearch")}
          onClick={() => {
            onChange("");
            innerRef.current?.focus();
          }}
          className="ios-icon-button ios-inline-search-clear"
        >
          <IClose size={15} />
        </Button>
      )}
    </div>
  );
});
