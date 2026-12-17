import type { InputHTMLAttributes } from "react";
import { ICheck } from "../../shared/ui/icons";
import "./source-checkbox.css";

type SourceCheckboxProps = Pick<InputHTMLAttributes<HTMLInputElement>, "checked" | "disabled" | "onChange"> & {
  tone?: "default" | "danger";
};

/** The surrounding row label still activates the native checkbox. */
export default function SourceCheckbox({ tone = "default", ...props }: SourceCheckboxProps) {
  return <span className="source-checkbox" data-tone={tone}>
    <input {...props} type="checkbox" className="source-checkbox-input" />
    <span className="source-checkbox-mark" aria-hidden="true"><ICheck size={14} strokeWidth={2.4} /></span>
  </span>;
}
