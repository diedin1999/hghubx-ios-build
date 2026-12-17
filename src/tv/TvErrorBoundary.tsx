import { useState, type ReactNode } from "react";
import ErrorBoundary, { type ErrorBoundaryProps } from "../shared/ui/ErrorBoundary";
import { useRemoteScope } from "./remote";

function TvModalBackScope({ name, onBack }: { name: string; onBack: () => void }) {
  useRemoteScope({
    id: `error-${name}`,
    priority: 100,
    onKey: (key) => {
      if (key === "back") {
        onBack();
        return true;
      }
      return false;
    },
  });
  return null;
}

export type TvErrorBoundaryProps = Omit<ErrorBoundaryProps, "edition">;

export default function TvErrorBoundary({
  fallbackAddon,
  resetKeys,
  ...props
}: TvErrorBoundaryProps) {
  const [backReset, setBackReset] = useState(0);
  const backHandler = props.onBack ?? props.onHome;
  const modalBackAddon: ReactNode =
    props.modal && backHandler ? (
      <TvModalBackScope
        name={props.name}
        onBack={() => {
          setBackReset((n) => n + 1);
          backHandler();
        }}
      />
    ) : null;

  return (
    <ErrorBoundary
      {...props}
      edition="tv"
      resetKeys={resetKeys ? [...resetKeys, backReset] : [backReset]}
      fallbackAddon={
        modalBackAddon || fallbackAddon ? (
          <>
            {modalBackAddon}
            {fallbackAddon}
          </>
        ) : undefined
      }
    />
  );
}
