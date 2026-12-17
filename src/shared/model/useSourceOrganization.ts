import { useEffect, useState } from "react";
import { STORAGE_KEYS } from "../storage/storage";
import { EMPTY_ORGANIZATION, readSourceOrganization, type SourceOrganization } from "./sourceOrganization";

function readSafe(): SourceOrganization {
  try {
    return readSourceOrganization();
  } catch {
    return EMPTY_ORGANIZATION;
  }
}

export function useSourceOrganization(): SourceOrganization {
  const [organization, setOrganization] = useState<SourceOrganization>(readSafe);

  useEffect(() => {
    const refresh = () => {
      try {
        setOrganization(readSourceOrganization());
      } catch {
        // Keep last valid in-memory state if storage is malformed.
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEYS.sourceOrganization || event.key === null) refresh();
    };
    refresh();
    window.addEventListener("hg:source-org-changed", refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("hg:source-org-changed", refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return organization;
}
