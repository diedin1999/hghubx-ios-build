import type { Plugin } from "vite";
import postcss, { type Plugin as PostcssPlugin } from "postcss";
import presetEnv from "postcss-preset-env";
import { transform } from "lightningcss";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

function findClosingParen(input: string, openIndex: number): number {
  let depth = 1;
  let quote: string | null = null;
  for (let i = openIndex + 1; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function parseColorMixStop(raw: string): { color: string; weight: number | null } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const trailing = /^(.*?(?:\)|\s))(\d+(?:\.\d+)?)%$/s.exec(trimmed);
  if (trailing && trailing[1].trim()) {
    return { color: trailing[1].trim(), weight: Number(trailing[2]) };
  }
  const leading = /^(\d+(?:\.\d+)?)%\s+(.+)$/s.exec(trimmed);
  if (leading && leading[2].trim()) {
    return { color: leading[2].trim(), weight: Number(leading[1]) };
  }
  return { color: trimmed, weight: null };
}

function pickColorMixStop(inner: string, prop: string, inGradient: boolean): string | null {
  const parts = splitTopLevelCommas(inner);
  if (parts.length !== 3 || !/^in\s+/i.test(parts[0])) return null;
  const s1 = parseColorMixStop(parts[1]);
  const s2 = parseColorMixStop(parts[2]);
  if (!s1 || !s2) return null;
  const c1 = replaceColorMixInValue(s1.color, prop) ?? s1.color;
  const c2 = replaceColorMixInValue(s2.color, prop) ?? s2.color;
  let w1: number;
  let w2: number;
  if (s1.weight !== null && s2.weight !== null) {
    w1 = s1.weight;
    w2 = s2.weight;
  } else if (s1.weight !== null) {
    w1 = s1.weight;
    w2 = 100 - s1.weight;
  } else if (s2.weight !== null) {
    w2 = s2.weight;
    w1 = 100 - s2.weight;
  } else {
    w1 = 50;
    w2 = 50;
  }
  const pickSecond = w1 < w2;
  const chosen = pickSecond ? c2 : c1;
  const other = pickSecond ? c1 : c2;
  if (chosen.toLowerCase() !== "transparent") return chosen;

  const propLower = prop.toLowerCase();
  if (/^(?:border|outline|stroke|fill|color|text-decoration|column-rule)(?:$|-)/.test(propLower)) {
    return other.toLowerCase() !== "transparent" ? other : chosen;
  }
  if (/^background(?:$|-)/.test(propLower)) {
    return inGradient ? "transparent" : "var(--p-s2)";
  }
  return chosen;
}

export function replaceColorMixInValue(value: string, prop: string): string | null {
  if (!/color-mix\s*\(/i.test(value)) return null;
  const re = /color-mix\s*\(/gi;
  let match: RegExpExecArray | null;
  let cursor = 0;
  let out = "";
  let replaced = false;
  const inGradient = /\bgradient\s*\(/i.test(value);
  while ((match = re.exec(value)) !== null) {
    const start = match.index;
    if (start > 0 && /[\w-]/.test(value[start - 1])) continue;
    const openParen = start + match[0].length - 1;
    const closeParen = findClosingParen(value, openParen);
    if (closeParen === -1) return null;
    const inner = value.slice(openParen + 1, closeParen);
    const replacement = pickColorMixStop(inner, prop, inGradient);
    if (!replacement) return null;
    out += value.slice(cursor, start) + replacement;
    cursor = closeParen + 1;
    re.lastIndex = cursor;
    replaced = true;
  }
  if (!replaced) return null;
  out += value.slice(cursor);
  return out;
}

function isInsideColorMixSupports(node: postcss.ChildNode): boolean {
  let cur: postcss.Container | postcss.Document | undefined = node.parent;
  while (cur) {
    if (cur.type === "atrule") {
      const atRule = cur as postcss.AtRule;
      if (atRule.name.toLowerCase() === "supports" && /color-mix\s*\(/i.test(atRule.params)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

// Run after CSS collection: cascade-layer priorities must be computed against
// the entire stylesheet, including styles imported by lazy-loaded pages.
export const legacyValueFallbacks: PostcssPlugin = {
  postcssPlugin: "hghubx-legacy-values",
  Once(root) {
    root.walkDecls(declaration => {
      const prop = declaration.prop.toLowerCase();
      // Chromium 85-110 Android System WebView (e.g. WebView 92/96 on Android 11-13)
      // crashes in Blink GestureManager::HandleGestureTap -> TextFragmentHandler::IsOverTextFragment
      // -> HitTestResult::GetPosition() with CHECK(!DisplayLockUtilities::NearestLockedExclusiveAncestor)
      // (SIGTRAP) when a tap handler hides the tapped layer with `content-visibility: hidden`
      // (or locks subtrees with `content-visibility: auto`). Modern engines (>= Chrome 111 /
      // Safari 16.2) receive the unmodified modern stylesheet; strip display-locking only on the
      // legacy CSS track while keeping `visibility: hidden; contain: strict; pointer-events: none`.
      if (
        (prop === "content-visibility" && /^(?:hidden|auto)\b/i.test(declaration.value.trim())) ||
        prop === "contain-intrinsic-size" ||
        prop.startsWith("contain-intrinsic-")
      ) {
        declaration.remove();
        return;
      }
      if (/dv[hw]\b/.test(declaration.value)) {
        declaration.cloneBefore({ value: declaration.value.replace(/dv([hw])\b/g, "v$1") });
      }
    });
    // Dynamic colour mixing cannot be statically evaluated when custom properties
    // participate. Pick the dominant stop (avoiding 1:1 accent-on-accent text or
    // transparent borders) inside a @supports not (...) override for old engines.
    root.walkRules(rule => {
      if (isInsideColorMixSupports(rule)) return;
      const clones: postcss.Declaration[] = [];
      rule.each(child => {
        if (child.type !== "decl") return;
        const fallbackValue = replaceColorMixInValue(child.value, child.prop);
        if (fallbackValue !== null) {
          clones.push(child.clone({ value: fallbackValue.replace(/dv([hw])\b/g, "v$1") }));
        }
      });
      if (clones.length > 0) {
        // var() declarations can fail at computed-value time; an earlier
        // declaration alone is not a fallback. Override only on old engines.
        const support = postcss.atRule({ name: "supports", params: "not (color: color-mix(in srgb, red, blue))" });
        const fallback = postcss.rule({ selector: rule.selector });
        fallback.append(clones);
        support.append(fallback);
        rule.after(support);
      }
    });
  },
};

// Minimal legacy Chromium (52+) fallbacks for shared startup/agreement markup bundled into TV builds.
// TV-specific flex-gap fallbacks live in `tv.css`, `player.css`, and `search.css`.
const TV_COMPATIBILITY_CSS = [
  "*, *::before, *::after { box-sizing:border-box; }",
  "body { margin:0; }",
  "@supports not (width:min(100%,680px)) {",
  "  .hg-launch-mark { width:132px; height:132px; }",
  "  .hg-launch-wordmark { font-size:32px; }",
  "}",
  "@supports not (aspect-ratio:1) {",
  "  .hg-launch-mark { width:132px; height:132px; }",
  "  @media(max-height:440px) { .hg-launch-mark { width:92px; height:92px; } }",
  "}",
  "html[data-legacy-flex-gap] .hg-agreement-actions { gap:0 !important; }",
  "html[data-legacy-flex-gap] .hg-agreement-check input { margin-right:10px; }",
  "html[data-legacy-flex-gap] .hg-agreement-actions button + button { margin-left:10px; }",
].join("\n");

export type LegacyCssOptions = {
  chrome?: number;
  safari?: number;
  edition?: "standard" | "tv";
};

export interface CascadeLayerDepths {
  componentsDepth: number;
  utilitiesDepth: number;
  unlayeredDepth: number;
  preLayerCount: number;
  postLayerCount: number;
}

interface BundleItemLike {
  type: string;
  fileName: string;
  isEntry?: boolean;
  source?: string | Uint8Array;
  viteMetadata?: { importedCss?: Set<string> };
}

export function findMainCssAsset<T extends BundleItemLike>(
  bundle: Record<string, T>,
): (T & { type: "asset"; source: string | Uint8Array }) | null {
  const items = Object.values(bundle);
  for (const item of items) {
    if (item.type !== "chunk" || !item.isEntry) continue;
    const importedCss = item.viteMetadata?.importedCss;
    if (!importedCss || importedCss.size === 0) continue;
    for (const cssFile of importedCss) {
      const candidate = bundle[cssFile] ?? items.find((b) => b.type === "asset" && b.fileName === cssFile);
      if (candidate && candidate.type === "asset" && candidate.source !== undefined) {
        return candidate as T & { type: "asset"; source: string | Uint8Array };
      }
    }
  }

  const htmlAsset = items.find((item) => item.type === "asset" && /(?:^|\/)index\.html$/.test(item.fileName));
  if (htmlAsset && htmlAsset.source !== undefined) {
    const html = typeof htmlAsset.source === "string"
      ? htmlAsset.source
      : Buffer.from(htmlAsset.source).toString("utf8");
    const linkMatch = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+\.css)["']/i.exec(html)
      ?? /<link\b[^>]*href=["']([^"']+\.css)["'][^>]*rel=["']stylesheet["']/i.exec(html);
    if (linkMatch) {
      const rel = linkMatch[1].replace(/^\/+/, "");
      const candidate = bundle[rel] ?? items.find((b) => b.type === "asset" && b.fileName === rel);
      if (candidate && candidate.type === "asset" && candidate.source !== undefined) {
        return candidate as T & { type: "asset"; source: string | Uint8Array };
      }
    }
  }

  const fallback = items.find(
    (item) => item.type === "asset" && /(?:^|\/)(?:style|index)-[^/]+\.css$/.test(item.fileName),
  );
  return fallback && fallback.source !== undefined
    ? (fallback as T & { type: "asset"; source: string | Uint8Array })
    : null;
}

function measureRuleNotDepth(css: string, pattern: RegExp, label: string): number {
  const match = pattern.exec(css);
  if (!match) {
    throw new Error(`measureMainCssCascadeLayers: failed to locate ${label} depth probe in main stylesheet`);
  }
  return match[1].length / 9;
}

export function measureMainCssCascadeLayers(mainCss: string): CascadeLayerDepths {
  const componentsDepth = measureRuleNotDepth(
    mainCss,
    /\.ios-page((?::not\(#\\#\))+)\{/,
    "@layer components (.ios-page)",
  );
  const utilitiesDepth = measureRuleNotDepth(
    mainCss,
    /\.flex((?::not\(#\\#\))+)\{display:flex/,
    "@layer utilities (.flex)",
  );
  const step = utilitiesDepth - componentsDepth;
  const preLayerCount = componentsDepth - 2;
  let unlayeredDepth = 0;
  for (const match of mainCss.matchAll(/(?::not\(#\\#\))+/g)) {
    const depth = match[0].length / 9;
    if (depth > unlayeredDepth) unlayeredDepth = depth;
  }
  const postLayerCount = unlayeredDepth - (utilitiesDepth + 1);
  if (step !== 1 || preLayerCount < 0 || postLayerCount < 0) {
    throw new Error(
      `measureMainCssCascadeLayers: unexpected cascade-layer depths (components=${componentsDepth}, utilities=${utilitiesDepth}, unlayered=${unlayeredDepth})`,
    );
  }
  return { componentsDepth, utilitiesDepth, unlayeredDepth, preLayerCount, postLayerCount };
}

export function buildCascadeLayerPadScaffold(layers: CascadeLayerDepths, prefix: string): string {
  const preNames = Array.from({ length: layers.preLayerCount }, (_, i) => `__hg_${prefix}_pre_${i}`);
  const postNames = Array.from({ length: layers.postLayerCount }, (_, i) => `__hg_${prefix}_post_${i}`);
  const layerOrder = [...preNames, "theme", "base", "components", "utilities", ...postNames];
  return [
    `@layer ${layerOrder.join(", ")};`,
    ...preNames.map((name, i) => `@layer ${name} { .__hg-${prefix}-pad-pre-${i} { opacity: 1; } }`),
    `@layer theme { .__hg-${prefix}-pad-theme { opacity: 1; } }`,
    `@layer base { .__hg-${prefix}-pad-base { opacity: 1; } }`,
    `@layer components { .__hg-${prefix}-pad-components { opacity: 1; } }`,
    `@layer utilities { .__hg-${prefix}-pad-utilities { opacity: 1; } }`,
    ...postNames.map((name, i) => `@layer ${name} { .__hg-${prefix}-pad-post-${i} { opacity: 1; } }`),
  ].join("\n");
}

export function createStripPadScaffoldPlugin(prefix: string): PostcssPlugin {
  const re = new RegExp(`^\\.__hg-${prefix}-pad-[\\w-]+\\b`);
  return {
    postcssPlugin: `hghubx-strip-${prefix}-pad-scaffold`,
    Once(root) {
      root.walkRules((rule) => {
        if (re.test(rule.selector)) rule.remove();
      });
    },
  };
}

export const MODERN_CSS_TARGETS = {
  chrome: 111 << 16,
  safari: (16 << 16) | (2 << 8),
};

function hash8(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 8);
}

/**
 * Legacy-only PostCSS pass: fold Tailwind v4's `@layer properties` fallback block
 * into `@layer theme` (layer 0) so cascade-layer polyfill stays at 4 layers max
 * (`theme`, `base`, `components`, `utilities`) instead of 5, avoiding depth-4
 * `:not(#\#)` on `*, ::before, ::after` and depth-5 on unlayered rules.
 */
export const foldPropertiesLayer: PostcssPlugin = {
  postcssPlugin: "hghubx-fold-properties-layer",
  Once(root) {
    root.walkAtRules("layer", (atRule) => {
      if (!atRule.nodes || atRule.nodes.length === 0) {
        const names = atRule.params
          .split(",")
          .map((part) => part.trim())
          .filter((name) => name.length > 0 && name !== "properties");
        if (names.length === 0) {
          atRule.remove();
        } else {
          atRule.params = names.join(", ");
        }
        return;
      }
      if (atRule.params.trim() === "properties") {
        atRule.params = "theme";
      }
    });
  },
};

export function findLegacyMainCssAsset<T extends BundleItemLike>(
  bundle: Record<string, T>,
): (T & { type: "asset"; source: string | Uint8Array }) | null {
  const items = Object.values(bundle);
  const legacy = items.find(
    (item) => item.type === "asset" && /(?:^|\/)(?:style|index)-legacy-[^/]+\.css$/.test(item.fileName),
  );
  if (legacy && legacy.source !== undefined) {
    return legacy as T & { type: "asset"; source: string | Uint8Array };
  }
  return findMainCssAsset(bundle);
}

function buildDualCssLoaderSnippet(modernHref: string, legacyHref: string): string {
  // Keep ES5-only and free of literal `<` inside the script body so Tauri's
  // HTML CSP hasher and legacy WebViews parse it identically.
  const modernLit = JSON.stringify(modernHref);
  const legacyLit = JSON.stringify(legacyHref);
  return (
    `<script>(function(){var m=typeof CSSLayerBlockRule==="function"` +
    `&&typeof CSS!=="undefined"&&typeof CSS.supports==="function"` +
    `&&CSS.supports("height","100dvh")` +
    `&&CSS.supports("color","color-mix(in srgb,red,blue)")` +
    `&&CSS.supports("translate","0");` +
    `window.__HG_MODERN_CSS__=m;` +
    `var h=m?${modernLit}:${legacyLit};` +
    `if(document.readyState==="loading"){document.write("\\x3clink rel=\\"stylesheet\\" href=\\""+h+"\\"\\x3e");}` +
    `else{var l=document.createElement("link");l.rel="stylesheet";l.href=h;document.head.appendChild(l);}` +
    `})();</script><noscript><link rel="stylesheet" href="${legacyHref}"></noscript>`
  );
}

export function legacyCss(options: LegacyCssOptions = {}): Plugin {
  const chrome = options.chrome ?? 66;
  const safari = options.safari;
  const isTv = options.edition === "tv"
    || (options.edition === undefined && (process.env.VITE_APP_EDITION === "tv" || (chrome <= 60 && safari === undefined)));
  const browsers = safari !== undefined
    ? [`Chrome >= ${chrome}`, `Safari >= ${safari}`]
    : [`Chrome >= ${chrome}`];
  const targets = safari !== undefined
    ? { chrome: chrome << 16, safari: safari << 16 }
    : { chrome: chrome << 16 };
  const makePresetEnv = () =>
    presetEnv({
      browsers,
      stage: 2,
      features: {
        "cascade-layers": true,
        "nesting-rules": true,
        "custom-properties": false,
        "focus-visible-pseudo-class": false,
        "focus-within-pseudo-class": false,
        "has-pseudo-class": false,
      },
    });
  return {
    name: "hghubx-legacy-css",
    apply: "build",
    enforce: "post",
    async generateBundle(_, bundle) {
      const compatibility = isTv
        ? TV_COMPATIBILITY_CSS
        : readFileSync(new URL("../src/styles/legacy-webview.css", import.meta.url), "utf8");
      const cssAssets = Object.values(bundle).filter(
        (asset): asset is Extract<typeof asset, { type: "asset" }> =>
          asset.type === "asset" && asset.fileName.endsWith(".css"),
      );
      if (cssAssets.length === 0) return;

      const processLegacyAndMinify = async (
        fileName: string,
        cssInput: string,
        extraPlugins: PostcssPlugin[] = [],
      ): Promise<Uint8Array> => {
        const result = await postcss([
          foldPropertiesLayer,
          legacyValueFallbacks,
          makePresetEnv(),
          ...extraPlugins,
        ]).process(cssInput, { from: fileName, map: false });
        for (const warning of result.warnings()) this.warn(warning.toString());
        return transform({
          filename: fileName,
          code: Buffer.from(result.css),
          targets,
          minify: true,
        }).code;
      };

      // TV edition: single legacy Chromium (52+) stylesheet with static <link rel="stylesheet">.
      if (isTv) {
        for (const asset of cssAssets) {
          const source = typeof asset.source === "string"
            ? asset.source
            : Buffer.from(asset.source).toString("utf8");
          asset.source = await processLegacyAndMinify(asset.fileName, `${source}\n${compatibility}`);
        }
        return;
      }

      // Standard edition (cssCodeSplit: false): emit dual modern (native @layer, zero :not(#\#),
      // no legacy-webview.css) + legacy (Chrome 66 / Safari 13) stylesheets selected at boot.
      const mainAsset = cssAssets.length === 1 ? cssAssets[0] : findMainCssAsset(bundle);
      if (!mainAsset) {
        throw new Error("hghubx-legacy-css: main entry stylesheet not found in bundle");
      }
      const mainRaw = typeof mainAsset.source === "string"
        ? mainAsset.source
        : Buffer.from(mainAsset.source).toString("utf8");

      const modernMinified = transform({
        filename: mainAsset.fileName,
        code: Buffer.from(mainRaw),
        targets: MODERN_CSS_TARGETS,
        minify: true,
      }).code;
      const legacyMinified = await processLegacyAndMinify(
        mainAsset.fileName,
        `${mainRaw}\n${compatibility}`,
      );

      mainAsset.source = modernMinified;
      const legacyFileName = `assets/style-legacy-${hash8(legacyMinified)}.css`;
      this.emitFile({
        type: "asset",
        fileName: legacyFileName,
        source: legacyMinified,
      });

      const htmlAsset = Object.values(bundle).find(
        (item): item is Extract<typeof item, { type: "asset" }> =>
          item.type === "asset" && /(?:^|\/)index\.html$/.test(item.fileName),
      );
      if (htmlAsset && htmlAsset.source !== undefined) {
        const html = typeof htmlAsset.source === "string"
          ? htmlAsset.source
          : Buffer.from(htmlAsset.source).toString("utf8");
        const escapedFile = mainAsset.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const linkRe = new RegExp(
          `<link\\b[^>]*\\bhref=["']([^"']*${escapedFile})["'][^>]*>`,
          "i",
        );
        const match = linkRe.exec(html);
        if (!match) {
          throw new Error(`hghubx-legacy-css: could not locate <link> for ${mainAsset.fileName} in index.html`);
        }
        const modernHref = match[1];
        const prefix = modernHref.slice(0, modernHref.length - mainAsset.fileName.length);
        const legacyHref = `${prefix}${legacyFileName}`;
        htmlAsset.source = html.replace(
          match[0],
          buildDualCssLoaderSnippet(modernHref, legacyHref),
        );
      }
    },
  };
}
