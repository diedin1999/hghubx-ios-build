import type { SourcePreviewInstallStatus, SourcePreviewItem } from "../api/api";
import { tr } from "../i18n";

export type PreviewTone = "new" | "upgrade" | "muted" | "warn";

export function extractPreviewInputHost(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.toLowerCase() || null;
    } catch {
      return null;
    }
  }
  if (!trimmed.startsWith("{") && !trimmed.startsWith("hghubx-") && !/\s/.test(trimmed)) {
    const slash = trimmed.indexOf("/");
    if (slash > 0) {
      const host = trimmed.slice(0, slash);
      if (host.includes(".") && !host.includes(":")) {
        return host.toLowerCase();
      }
    }
  }
  return null;
}

export function formatOriginDisplay(origin: string): string {
  return origin
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

export function formatPackageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function sourcePreviewMonogram(name: string, id: string): string {
  const text = (name || id || "").trim();
  if (!text) return "S";
  const first = Array.from(text)[0] || "S";
  return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

export function previewInstallStatusMeta(status: SourcePreviewInstallStatus): {
  label: string;
  shortLabel: string;
  tone: PreviewTone;
} {
  switch (status) {
    case "upgrade":
      return {
        label: tr("source.previewStatusUpgrade"),
        shortLabel: tr("lan.statusUpgrade"),
        tone: "upgrade",
      };
    case "same":
      return {
        label: tr("source.previewStatusSame"),
        shortLabel: tr("lan.statusSame"),
        tone: "muted",
      };
    case "downgrade":
      return {
        label: tr("source.previewStatusDowngrade"),
        shortLabel: tr("lan.statusOlder"),
        tone: "warn",
      };
    case "conflict":
      return {
        label: tr("source.previewStatusModified"),
        shortLabel: tr("lan.statusConflict"),
        tone: "warn",
      };
    default:
      return {
        label: tr("source.previewStatusNew"),
        shortLabel: tr("lan.statusNew"),
        tone: "new",
      };
  }
}

export function previewSingleActionLabel(status: SourcePreviewInstallStatus): string {
  switch (status) {
    case "upgrade":
      return tr("source.previewActionUpgrade");
    case "same":
      return tr("source.previewActionReimport");
    case "downgrade":
    case "conflict":
      return tr("source.previewActionOverwrite");
    default:
      return tr("source.previewActionImportEnable");
  }
}

export function previewSignatureMeta(sig: SourcePreviewItem["signature"]): {
  label: string;
  verified: boolean;
  fingerprint: string;
} {
  const fp = (sig.fingerprint || "").trim();
  if (sig.status === "trusted") {
    return { label: tr("source.previewSigTrusted"), verified: true, fingerprint: fp };
  }
  if (sig.status === "self_signed") {
    return { label: tr("source.previewSigSelfSigned"), verified: true, fingerprint: fp };
  }
  return { label: tr("source.previewSigUnsigned"), verified: false, fingerprint: "" };
}

export function collectPreviewCapabilities(item: SourcePreviewItem): string[] {
  const c = item.capabilities;
  const out: string[] = [];
  if (c.home) out.push(tr("nav.home"));
  if (c.search) out.push(tr("common.search"));
  if (c.catalog.categories) out.push(tr("nav.categories"));
  if (c.catalog.rankings) out.push(tr("source.previewCapRankings"));
  if (c.catalog.topics) out.push(tr("common.collections"));
  if (c.catalog.authors) out.push(tr("authors.authors"));
  if (c.posts) out.push(tr("common.posts"));
  if (c.detail.episodes) out.push(tr("common.episodes"));
  if (c.detail.comments) out.push(tr("common.comments"));
  if (c.lines) out.push(tr("source.previewCapLines"));
  if (c.account) out.push(tr("source.previewCapAccount"));
  return out;
}

export function summarizeBundlePreview(items: readonly SourcePreviewItem[]): {
  total: number;
  newCount: number;
  upgradeCount: number;
  otherInstalledCount: number;
  actionableCount: number;
} {
  let newCount = 0;
  let upgradeCount = 0;
  let otherInstalledCount = 0;
  for (const item of items) {
    if (item.installStatus === "new") newCount += 1;
    else if (item.installStatus === "upgrade") upgradeCount += 1;
    else otherInstalledCount += 1;
  }
  return {
    total: items.length,
    newCount,
    upgradeCount,
    otherInstalledCount,
    actionableCount: newCount + upgradeCount,
  };
}
