#!/usr/bin/env node
/**
 * 在 HarmonyOS CI 执行 `cargo tauri ohos init --ci` 后，为生成的 ArkTS 工程注入原生桥接插件：
 * - `ShareBridgePlugin`（`hghubx.share`）：
 *   1. 使用 `@kit.CoreFileKit` 的 `fileUri.getUriFromPath` 将沙箱路径转为合法的
 *      `file://<bundleName>/...` URI；
 *   2. 优先经 `@kit.ShareKit`（`systemShare.ShareController`）+ `@kit.ArkData`（UTD `PLAIN_TEXT`）
 *      拉起 HarmonyOS NEXT 原生系统分享面板；
 *   3. 回退 `ohos.want.action.sendData`（兼容无 ShareKit 环境）；
 *   4. 最终回退 `@ohos.file.picker` 的 `DocumentViewPicker.save`（系统原生「另存为」弹窗），
 *      直接把全量日志写入用户选定的公共目录文件，确保一定弹出原生交互弹窗。
 * - `WindowBridgePlugin`（`hghubx.window`）：
 *   1. `set-orientation`：横屏切 `AUTO_ROTATION_LANDSCAPE`，退出横屏先切 `PORTRAIT` 并以单调令牌
 *      在 450ms 后恢复 `AUTO_ROTATION_RESTRICTED`（尊重系统旋转锁）；
 *   2. `set-immersive`：切换主窗口状态栏/导航栏可见性，尽力同步底部手势条 `navigationIndicator`，
 *      并在退出沉浸态时按最近主题色恢复系统栏图标颜色；
 *   3. `set-system-bar-theme`：随生效深浅色同步状态栏/导航栏图标色（`#FFFFFFFF`/`#FF000000`）与
 *      窗口底色（`#FF121212`/`#FFEEECE7`，API 20+ 同步容器底色）；
 *      所有窗口操作均 `try/catch` 兜底，兼容 2in1/PC、悬浮窗与分屏模式；
 *   4. `deep-link`：接收来自 `EntryAbility.onCreate` / `onNewWant` 的 `hghubx://` 深链，
 *      冷启动插件尚未就绪时暂存待投递槽位并在 `onInstall` 时经主线程同步事件回传 Rust，
 *      热启动直接投递。
 * - `EntryAbility.ets` 系统主题初始化与深链分发：
 *   1. 在 `onCreate` 显式调用 `setColorMode(COLOR_MODE_NOT_SET)`，确保应用层始终跟随系统深浅色；
 *   2. 启动阶段系统栏图标色初始化为 `#FFFFFFFF`，匹配 `#071218` 深色启动遮罩，待启动退场后由前端同步真实主题；
 *   3. 在 `onCreate` 与 `onNewWant` 转发 `want?.uri` 至 `dispatchOhosDeepLink`，并在 `module.json5`
 *      为 `EntryAbility` 幂等追加独立的 `hghubx://import` `skills` 声明（不改动桌面启动器 skill）。
 * - `HapticBridgePlugin`（`hghubx.haptic`）：
 *   经 `@kit.SensorServiceKit` 触发系统触觉反馈，并在 `module.json5` 幂等补齐 `ohos.permission.VIBRATE`。
 * - `MediaBridgePlugin`（`hghubx.media`）：
 *   经 `@kit.AVSessionKit`、`@kit.BackgroundTasksKit`、`@kit.AbilityKit`、`@kit.ImageKit` 与 `@kit.ArkTS`
 *   同步播控中心媒体卡片与音频后台长时任务，通过主线程同步事件回传 `media-action` 指令，
 *   并在 `module.json5` 幂等补齐 `ohos.permission.KEEP_BACKGROUND_RUNNING` 与
 *   `EntryAbility.backgroundModes: ["audioPlayback"]`。
 * - `module.json5` 原生库压缩：
 *   为 `entry_mobile` / `entry_desktop` 统一幂等开启 `"compressNativeLibs": true`，避免 `.so` 以未压缩
 *   `ZIP_STORED` 形态打入 `.hap` 导致安装包体积翻倍（安装时由系统自动解压，多模块保持一致）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const ohosRoot = [
  path.join(process.cwd(), "src-tauri", "gen", "ohos"),
  path.join(process.cwd(), "gen", "ohos"),
  path.join(repoRoot, "src-tauri", "gen", "ohos"),
].find((candidate) => fs.existsSync(candidate));

if (!ohosRoot) {
  console.log("[patch-ohos-project] 跳过：src-tauri/gen/ohos 尚未生成");
  process.exit(0);
}

const SHARE_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import Want from '@ohos.app.ability.Want';
import { wantConstant } from '@kit.AbilityKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { systemShare } from '@kit.ShareKit';
import picker from '@ohos.file.picker';

const SHARE_REQUEST_TYPE = 'hghubx.share.FileRequest';
const SHARE_RESPONSE_TYPE = 'hghubx.share.FileResponse';

interface ShareFileRequest {
  path: string;
  filename: string;
  title: string;
}

class ShareFileResponse {
  readonly outcome: string;
  readonly detail: string;

  constructor(outcome: string, detail: string) {
    this.outcome = outcome;
    this.detail = detail;
  }
}

export class ShareBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.share';
  readonly requires: BridgeContextRequirement[] = ['ability'];

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (action !== 'share-file') {
      throw new Error(\`Unsupported hghubx.share action '\${action}'\`);
    }
    if (payload.typeName !== SHARE_REQUEST_TYPE || typeof payload.value !== 'object') {
      throw new Error(\`hghubx.share.share-file requires bridge type \${SHARE_REQUEST_TYPE}\`);
    }
    const req = payload.value as ShareFileRequest;
    if (typeof req.path !== 'string' || req.path.trim().length === 0) {
      throw new Error('share-file.path must not be empty');
    }
    const filename =
      typeof req.filename === 'string' && req.filename.trim().length > 0
        ? req.filename.trim()
        : 'hghubx-logs.jsonl.txt';
    const title =
      typeof req.title === 'string' && req.title.trim().length > 0
        ? req.title.trim()
        : filename;
    const uri: string = fileUri.getUriFromPath(req.path);
    const errors: string[] = [];

    // 1) Primary: HarmonyOS NEXT native system share sheet (@kit.ShareKit)
    try {
      const shareData: systemShare.SharedData = new systemShare.SharedData({
        utd: utd.UniformDataType.PLAIN_TEXT,
        uri: uri,
        title: title,
        description: filename,
      });
      const controller: systemShare.ShareController = new systemShare.ShareController(shareData);
      await controller.show(context.abilityContext, {
        selectionMode: systemShare.SelectionMode.SINGLE,
        previewMode: systemShare.SharePreviewMode.DEFAULT,
      });
      return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('shared', uri) };
    } catch (err) {
      errors.push(\`shareKit: \${String(err)}\`);
    }

    // 2) Fallback: implicit sendData share sheet with ability-qualified fileUri
    try {
      const sendWant: Want = {
        action: 'ohos.want.action.sendData',
        uri: uri,
        type: 'text/plain',
        flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION,
      };
      await context.abilityContext.startAbility(sendWant);
      return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('shared', uri) };
    } catch (err) {
      errors.push(\`sendData: \${String(err)}\`);
    }

    // 3) Guaranteed native dialog fallback: DocumentViewPicker.save to public storage
    try {
      const saveOptions = new picker.DocumentSaveOptions();
      saveOptions.newFileNames = [filename];
      saveOptions.fileSuffixChoices = ['文本文件|.txt'];
      const documentPicker = new picker.DocumentViewPicker(context.abilityContext);
      const uris: Array<string> = await documentPicker.save(saveOptions);
      if (!uris || uris.length === 0) {
        return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('cancelled', '') };
      }
      const destUri: string = uris[0];
      const src = fileIo.openSync(req.path, fileIo.OpenMode.READ_ONLY);
      try {
        let dst: fileIo.File;
        try {
          dst = fileIo.openSync(destUri, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
        } catch (_truncErr) {
          dst = fileIo.openSync(destUri, fileIo.OpenMode.READ_WRITE);
        }
        try {
          const chunk = new ArrayBuffer(65536);
          let offset = 0;
          while (true) {
            const n = fileIo.readSync(src.fd, chunk, { offset: offset });
            if (n <= 0) {
              break;
            }
            fileIo.writeSync(dst.fd, chunk, { offset: offset, length: n });
            offset += n;
          }
        } finally {
          fileIo.closeSync(dst);
        }
      } finally {
        fileIo.closeSync(src);
      }
      return { typeName: SHARE_RESPONSE_TYPE, value: new ShareFileResponse('saved', destUri) };
    } catch (err) {
      errors.push(\`savePicker: \${String(err)}\`);
      throw new Error(errors.join(' | '));
    }
  }
}
`;

const BROWSER_FETCH_SHEET_ETS = `import {
  BuilderNode,
  ComponentContent,
  FrameNode,
  NodeController,
  RenderOptions,
  UIContext,
} from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import window from '@ohos.window';

const MAX_BF_SESSIONS = 4;
const BF_IDLE_HIBERNATE_MS = 5000;
const BF_NAV_FALLBACK_HIBERNATE_MS = 15000;

export interface BfNavigatePayload {
  sourceId: string;
  url: string;
  allowedOrigins: string[];
  cookiesJson: string;
  title: string;
  allowAnyHttpsNav?: boolean;
}

export interface BfEvalPayload {
  sourceId: string;
  script: string;
}

export interface BfSetVisiblePayload {
  sourceId: string;
  visible: boolean;
  title: string;
  dark?: boolean;
  manualCapture?: boolean;
  saveLabel?: string;
  reloadLabel?: string;
  cancelLabel?: string;
}

export interface BfCookiesPayload {
  sourceId: string;
  url: string;
}

class ParsedBfUrl {
  readonly scheme: string;
  readonly host: string;
  readonly port: number;

  constructor(scheme: string, host: string, port: number) {
    this.scheme = scheme;
    this.host = host;
    this.port = port;
  }
}

class AvoidInsets {
  readonly topPx: number;
  readonly bottomPx: number;

  constructor(topPx: number, bottomPx: number) {
    this.topPx = topPx;
    this.bottomPx = bottomPx;
  }
}

export class BfNavResult {
  readonly nativeUrl: string;
  readonly status: number;
  readonly loadSeq: number;
  readonly loadError: string | null;

  constructor(nativeUrl: string, status: number, loadSeq: number, loadError: string | null) {
    this.nativeUrl = nativeUrl;
    this.status = status;
    this.loadSeq = loadSeq;
    this.loadError = loadError;
  }
}

export class BfEvalResult {
  readonly nativeUrl: string;
  readonly status: number;
  readonly value: string | null;
  readonly loadSeq: number;
  readonly userCancelled: boolean;
  readonly userConfirmed: boolean;
  readonly hiddenOnNav: boolean;
  readonly loadError: string | null;

  constructor(
    nativeUrl: string,
    status: number,
    value: string | null,
    loadSeq: number,
    userCancelled: boolean,
    loadError: string | null,
    hiddenOnNav: boolean = false,
    userConfirmed: boolean = false,
  ) {
    this.nativeUrl = nativeUrl;
    this.status = status;
    this.value = value;
    this.loadSeq = loadSeq;
    this.userCancelled = userCancelled;
    this.userConfirmed = userConfirmed;
    this.hiddenOnNav = hiddenOnNav;
    this.loadError = loadError;
  }
}

function bfParseUrl(raw: string): ParsedBfUrl | null {
  const trimmed: string = raw.trim();
  const m: RegExpExecArray | null = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^\\/\\\\?#\\s]+)/.exec(trimmed);
  if (m === null) {
    return null;
  }
  if (m[0].length < trimmed.length) {
    const nextCh: string = trimmed.charAt(m[0].length);
    if (nextCh !== '/' && nextCh !== '?' && nextCh !== '#') {
      return null;
    }
  }
  const scheme: string = m[1].toLowerCase();
  const authority: string = m[2];
  if (
    authority.includes('@') ||
    authority.includes('[') ||
    authority.includes(']') ||
    authority.includes('\\\\')
  ) {
    return null;
  }
  const colonIdx: number = authority.indexOf(':');
  let host: string = authority;
  let port: number = scheme === 'https' ? 443 : 80;
  if (colonIdx >= 0) {
    if (colonIdx === 0 || authority.indexOf(':', colonIdx + 1) >= 0) {
      return null;
    }
    host = authority.slice(0, colonIdx);
    const portStr: string = authority.slice(colonIdx + 1);
    if (!/^\\d{1,5}$/.test(portStr)) {
      return null;
    }
    const p: number = Number.parseInt(portStr, 10);
    if (!Number.isFinite(p) || p <= 0 || p > 65535) {
      return null;
    }
    port = p;
  }
  host = host.toLowerCase().replace(/\\.+$/, '');
  if (host.length === 0) {
    return null;
  }
  return new ParsedBfUrl(scheme, host, port);
}

function bfSafeHost(rawUrl: string): string {
  const parsed: ParsedBfUrl | null = bfParseUrl(rawUrl);
  if (parsed === null || (parsed.scheme !== 'https' && parsed.scheme !== 'http')) {
    return '';
  }
  return parsed.host;
}

function bfIsBlockedHost(host: string): boolean {
  if (
    !host.includes('.') ||
    host === 'localhost' || host.endsWith('.localhost') ||
    host === 'local' || host.endsWith('.local') ||
    host === 'internal' || host.endsWith('.internal') ||
    host === 'home.arpa' || host.endsWith('.home.arpa') ||
    host.includes(':')
  ) {
    return true;
  }
  const parts: string[] = host.split('.');
  if (parts.length === 1 && (/^\\d+$/.test(parts[0]) || /^0x[0-9a-f]+$/.test(parts[0]))) {
    return true;
  }
  if (parts.length === 4) {
    const o: number[] = [0, 0, 0, 0];
    let allDigits: boolean = true;
    for (let i: number = 0; i < 4; i++) {
      const part: string = parts[i];
      if (/^0x[0-9a-f]+$/.test(part)) {
        return true;
      }
      if (!/^\\d+$/.test(part)) {
        allDigits = false;
        break;
      }
      if (part.length > 3 || (part.length > 1 && part.startsWith('0'))) {
        return true;
      }
      const n: number = Number.parseInt(part, 10);
      if (n < 0 || n > 255) {
        return true;
      }
      o[i] = n;
    }
    if (allDigits) {
      if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return false;
      if (o[0] === 0 || o[0] === 10 || o[0] === 127) return true;
      if (o[0] === 169 && o[1] === 254) return true;
      if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
      if (o[0] === 192 && o[1] === 168) return true;
      if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true;
      if (o[0] >= 224) return true;
    }
  }
  return false;
}

function bfOriginMatches(target: ParsedBfUrl, entry: string): boolean {
  const trimmed: string = entry.trim().replace(/\\/+$/, '');
  if (trimmed.length === 0) {
    return false;
  }
  const lower: string = trimmed.toLowerCase();
  if (lower.startsWith('https://*.')) {
    if (target.port !== 443) {
      return false;
    }
    const base: string = lower.slice(10).replace(/\\.+$/, '');
    if (base.length === 0) {
      return false;
    }
    const suffix: string = '.' + base;
    if (target.host.length <= suffix.length || !target.host.endsWith(suffix)) {
      return false;
    }
    const sub: string = target.host.slice(0, target.host.length - suffix.length);
    return sub.length > 0 && !sub.startsWith('.') && !sub.endsWith('.');
  }
  const allowed: ParsedBfUrl | null = bfParseUrl(trimmed);
  if (allowed === null || allowed.scheme !== 'https') {
    return false;
  }
  return target.host === allowed.host && target.port === allowed.port;
}

function bfIsAllowedAbout(trimmed: string): boolean {
  const lower: string = trimmed.toLowerCase();
  return lower === 'about:blank' ||
    lower.startsWith('about:blank#') ||
    lower.startsWith('about:blank?') ||
    lower === 'about:srcdoc' ||
    lower.startsWith('about:srcdoc#') ||
    lower.startsWith('about:srcdoc?');
}

function bfExtractPath(rawUrl: string): string {
  const schemeEnd: number = rawUrl.indexOf('://');
  if (schemeEnd < 0) {
    return '';
  }
  const rest: string = rawUrl.slice(schemeEnd + 3);
  const slashIdx: number = rest.indexOf('/');
  if (slashIdx < 0) {
    return '';
  }
  const qIdx: number = rest.indexOf('?', slashIdx);
  const hIdx: number = rest.indexOf('#', slashIdx);
  let end: number = rest.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  return rest.slice(slashIdx, end);
}

function bfIsChallengeSubframe(parsed: ParsedBfUrl, rawUrl: string): boolean {
  if (parsed.port !== 443) {
    return false;
  }
  if (parsed.host === 'challenges.cloudflare.com' || parsed.host.endsWith('.challenges.cloudflare.com')) {
    return true;
  }
  if (
    parsed.host === 'newassets.hcaptcha.com' ||
    parsed.host === 'assets.hcaptcha.com' ||
    parsed.host === 'js.hcaptcha.com' ||
    parsed.host === 'hcaptcha.com'
  ) {
    return true;
  }
  if (
    parsed.host === 'www.google.com' ||
    parsed.host === 'www.recaptcha.net' ||
    parsed.host === 'www.gstatic.com'
  ) {
    const p: string = bfExtractPath(rawUrl);
    return p === '/recaptcha' || p.startsWith('/recaptcha/');
  }
  return false;
}

function bfUrlAllowed(
  rawUrl: string,
  allowedOrigins: string[],
  isMainFrame: boolean,
  allowAnyHttpsNav: boolean = false,
): boolean {
  const trimmed: string = rawUrl.trim();
  if (bfIsAllowedAbout(trimmed)) {
    return true;
  }
  if (!isMainFrame && trimmed.toLowerCase().startsWith('blob:')) {
    const inner: string = trimmed.slice(5);
    if (inner.startsWith('null/')) {
      return true;
    }
    if (!inner.toLowerCase().startsWith('https://')) {
      return false;
    }
    return bfUrlAllowed(inner, allowedOrigins, false, allowAnyHttpsNav);
  }
  const parsed: ParsedBfUrl | null = bfParseUrl(trimmed);
  if (parsed === null || parsed.scheme !== 'https') {
    return false;
  }
  if (bfIsBlockedHost(parsed.host)) {
    return false;
  }
  if (allowAnyHttpsNav) {
    return true;
  }
  if (!isMainFrame && bfIsChallengeSubframe(parsed, trimmed)) {
    return true;
  }
  for (let i: number = 0; i < allowedOrigins.length; i++) {
    if (bfOriginMatches(parsed, allowedOrigins[i])) {
      return true;
    }
  }
  return false;
}

function readAvoidInsets(win: window.Window): AvoidInsets {
  let topPx: number = 0;
  let bottomPx: number = 0;
  try {
    const sysAvoid: window.AvoidArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
    topPx = sysAvoid.topRect.height;
    bottomPx = sysAvoid.bottomRect.height;
  } catch (_e) {
    // Best-effort system bar inset read.
  }
  try {
    const navAvoid: window.AvoidArea = win.getWindowAvoidArea(
      window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR,
    );
    if (navAvoid.bottomRect.height > bottomPx) {
      bottomPx = navAvoid.bottomRect.height;
    }
  } catch (_e) {
    // Best-effort gesture bar inset read.
  }
  return new AvoidInsets(topPx, bottomPx);
}

function applyCookiesJson(targetUrl: string, cookiesJson: string): void {
  const trimmed: string = cookiesJson.trim();
  if (trimmed.length <= 2) {
    return;
  }
  try {
    const parsed: Object | null = JSON.parse(trimmed) as Object | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    const rec: Record<string, Object> = parsed as Record<string, Object>;
    const keys: string[] = Object.keys(rec);
    for (let i: number = 0; i < keys.length; i++) {
      const k: string = keys[i];
      const rawVal: Object = rec[k];
      if (typeof rawVal !== 'string') {
        continue;
      }
      const v: string = rawVal as string;
      if (
        k.length === 0 ||
        v.length === 0 ||
        k.includes('=') ||
        k.includes(';') ||
        k.includes('\\r') ||
        k.includes('\\n') ||
        v.includes(';') ||
        v.includes('\\r') ||
        v.includes('\\n')
      ) {
        continue;
      }
      try {
        webview.WebCookieManager.configCookieSync(targetUrl, k + '=' + v + '; Path=/; Secure', true);
      } catch (_ce) {
        // Ignore optional per-cookie injection errors.
      }
    }
  } catch (_e) {
    // Ignore malformed cookies JSON.
  }
}

function encodeStringMapJson(entries: Map<string, string>): string {
  const parts: string[] = [];
  entries.forEach((value: string, key: string): void => {
    parts.push(JSON.stringify(key) + ':' + JSON.stringify(value));
  });
  return '{' + parts.join(',') + '}';
}

function unwrapJsResult(rawRes: string): string | null {
  if (rawRes.length === 0 || rawRes === 'null' || rawRes === 'undefined') {
    return null;
  }
  try {
    const parsed: Object | null = JSON.parse(rawRes) as Object | null;
    if (typeof parsed === 'string') {
      return parsed as string;
    }
    if (parsed === null) {
      return null;
    }
  } catch (_e) {
    // Fall through to raw string.
  }
  return rawRes;
}

function safeGetUrl(host: BfWebHostParams): string {
  if (!host.controllerAttached) {
    return '';
  }
  try {
    const u: string = host.controller.getUrl();
    return typeof u === 'string' ? u : '';
  } catch (_e) {
    return '';
  }
}

class BfWebHostParams {
  barTitle: string;
  allowedOrigins: string[];
  allowAnyHttpsNav: boolean = false;
  manualCapture: boolean = false;
  initialUrl: string = '';
  topInsetPx: number;
  bottomInsetPx: number;
  readonly controller: webview.WebviewController;
  readonly onAutoHide: () => void;
  readonly onPageStart: () => void;
  readonly onLoadSettled: () => void;
  readonly onHostUpdate: (host: string) => void;
  visibleInteractive: boolean = false;
  darkTheme: boolean = true;
  controllerAttached: boolean = false;
  hibernated: boolean = false;
  loadingMainFrame: boolean = false;
  pendingUrl: string = '';
  pendingCookiesJson: string = '';
  lastStatus: number = 0;
  loadSeq: number = 0;
  loadError: string = '';
  userCancelled: boolean = false;
  userConfirmed: boolean = false;
  autoHiddenOnNav: boolean = false;

  constructor(
    barTitle: string,
    allowedOrigins: string[],
    topInsetPx: number,
    bottomInsetPx: number,
    controller: webview.WebviewController,
    onAutoHide: () => void,
    onPageStart: () => void,
    onLoadSettled: () => void,
    onHostUpdate: (host: string) => void,
  ) {
    this.barTitle = barTitle;
    this.allowedOrigins = allowedOrigins;
    this.topInsetPx = topInsetPx;
    this.bottomInsetPx = bottomInsetPx;
    this.controller = controller;
    this.onAutoHide = onAutoHide;
    this.onPageStart = onPageStart;
    this.onLoadSettled = onLoadSettled;
    this.onHostUpdate = onHostUpdate;
  }
}

class BfWebNodeController extends NodeController {
  private hostNode: FrameNode | null = null;

  makeNode(_uiContext: UIContext): FrameNode | null {
    return this.hostNode;
  }

  attach(webNode: BuilderNode<[BfWebHostParams]>): void {
    this.hostNode = webNode.getFrameNode();
    try {
      this.rebuild();
    } catch (_e) {
      // Ignore rebuild before NodeContainer mount; makeNode will return hostNode on mount.
    }
  }

  detach(): void {
    if (this.hostNode === null) {
      return;
    }
    this.hostNode = null;
    try {
      this.rebuild();
    } catch (_e) {
      // Ignore rebuild if NodeContainer already unmounted.
    }
  }
}

@Builder
function buildOffscreenBfWeb(params: BfWebHostParams): void {
  Column() {
    Web({
      src: 'about:blank',
      controller: params.controller,
      incognitoMode: true,
    })
      .javaScriptAccess(true)
      .domStorageAccess(true)
      .multiWindowAccess(false)
      .fileAccess(false)
      .geolocationAccess(false)
      .mediaPlayGestureAccess(true)
      .backgroundColor(Color.Transparent)
      .width('100%')
      .height('100%')
      .onControllerAttached((): void => {
        params.controllerAttached = true;
        params.hibernated = false;
        try {
          params.controller.onActive();
        } catch (_activeErr) {
          // Best-effort initial activation for offscreen BuilderNode ArkWeb.
        }
        if (params.pendingUrl.length > 0) {
          const targetUrl: string = params.pendingUrl;
          const cookiesJson: string = params.pendingCookiesJson;
          params.pendingUrl = '';
          params.pendingCookiesJson = '';
          applyCookiesJson(targetUrl, cookiesJson);
          try {
            params.controller.loadUrl(targetUrl);
          } catch (_e) {
            params.loadError = 'error.sourceBrowserFetchFailed';
            params.loadingMainFrame = false;
            params.onLoadSettled();
          }
        }
      })
      .onLoadIntercept((event): boolean => {
        if (!event || !event.data) {
          return false;
        }
        const reqUrl: string = event.data.getRequestUrl();
        const isMain: boolean = event.data.isMainFrame();
        return !bfUrlAllowed(reqUrl, params.allowedOrigins, isMain, params.allowAnyHttpsNav);
      })
      .onPageBegin((event): void => {
        const navUrl: string = event && event.url ? event.url : '';
        if (navUrl.length === 0 || navUrl === 'about:blank') {
          return;
        }
        params.lastStatus = 0;
        params.loadError = '';
        params.loadingMainFrame = true;
        params.onHostUpdate(bfSafeHost(navUrl));
        params.onPageStart();
        if (params.visibleInteractive && !params.manualCapture) {
          params.autoHiddenOnNav = true;
          params.visibleInteractive = false;
          params.onAutoHide();
        }
      })
      .onHttpErrorReceive((event): void => {
        if (event && event.request.isMainFrame()) {
          const code: number = event.response.getResponseCode();
          if (code >= 0 && code <= 65535) {
            params.lastStatus = code;
          }
        }
      })
      .onErrorReceive((event): void => {
        if (event && event.request.isMainFrame()) {
          if (event.error.getErrorCode() !== -3) {
            params.loadError = 'error.sourceBrowserFetchFailed';
          }
          params.loadingMainFrame = false;
          params.onLoadSettled();
        }
      })
      .onPageEnd((event): void => {
        if (event && event.url === 'about:blank') {
          return;
        }
        params.loadSeq += 1;
        params.loadingMainFrame = false;
        const curUrl: string = event && event.url ? event.url : safeGetUrl(params);
        params.onHostUpdate(bfSafeHost(curUrl));
        params.onLoadSettled();
      })
      .onAlert((event): boolean => {
        if (event) {
          event.result.handleCancel();
        }
        return true;
      })
      .onConfirm((event): boolean => {
        if (event) {
          event.result.handleCancel();
        }
        return true;
      })
      .onPrompt((event): boolean => {
        if (event) {
          event.result.handleCancel();
        }
        return true;
      })
  }
  .width('100%')
  .height('100%')
}

type BfModalStateListener = (
  title: string,
  hostText: string,
  dark: boolean,
  manualCapture: boolean,
  saveLabel: string,
  reloadLabel: string,
  cancelLabel: string,
  topPx: number,
  bottomPx: number,
  veiled: boolean,
) => void;

class BfModalDialogParams {
  barTitle: string;
  hostText: string;
  darkTheme: boolean;
  manualCapture: boolean;
  saveLabel: string;
  reloadLabel: string;
  cancelLabel: string;
  topInsetPx: number;
  bottomInsetPx: number;
  veiled: boolean = false;
  readonly nodeController: BfWebNodeController;
  readonly onUserClose: () => void;
  readonly onUserConfirm: () => void;
  readonly onUserReload: () => void;
  onStateChange: BfModalStateListener | null = null;

  constructor(
    barTitle: string,
    hostText: string,
    darkTheme: boolean,
    manualCapture: boolean,
    saveLabel: string,
    reloadLabel: string,
    cancelLabel: string,
    topInsetPx: number,
    bottomInsetPx: number,
    nodeController: BfWebNodeController,
    onUserClose: () => void,
    onUserConfirm: () => void,
    onUserReload: () => void,
  ) {
    this.barTitle = barTitle;
    this.hostText = hostText;
    this.darkTheme = darkTheme;
    this.manualCapture = manualCapture;
    this.saveLabel = saveLabel;
    this.reloadLabel = reloadLabel;
    this.cancelLabel = cancelLabel;
    this.topInsetPx = topInsetPx;
    this.bottomInsetPx = bottomInsetPx;
    this.nodeController = nodeController;
    this.onUserClose = onUserClose;
    this.onUserConfirm = onUserConfirm;
    this.onUserReload = onUserReload;
  }

  notifyUiState(): void {
    const cb: BfModalStateListener | null = this.onStateChange;
    if (cb !== null) {
      cb(
        this.barTitle,
        this.hostText,
        this.darkTheme,
        this.manualCapture,
        this.saveLabel,
        this.reloadLabel,
        this.cancelLabel,
        this.topInsetPx,
        this.bottomInsetPx,
        this.veiled,
      );
    }
  }

  setVeiled(veiled: boolean): void {
    this.veiled = veiled;
    this.notifyUiState();
  }
}

@Component
struct BrowserFetchModalView {
  params: BfModalDialogParams = new BfModalDialogParams(
    '',
    '',
    true,
    false,
    '',
    '',
    '',
    0,
    0,
    new BfWebNodeController(),
    (): void => {},
    (): void => {},
    (): void => {},
  );
  @State barTitle: string = '';
  @State hostText: string = '';
  @State darkTheme: boolean = true;
  @State manualCapture: boolean = false;
  @State saveLabel: string = '';
  @State reloadLabel: string = '';
  @State cancelLabel: string = '';
  @State topInsetPx: number = 0;
  @State bottomInsetPx: number = 0;
  @State veiled: boolean = false;

  aboutToAppear(): void {
    this.barTitle = this.params.barTitle;
    this.hostText = this.params.hostText;
    this.darkTheme = this.params.darkTheme;
    this.manualCapture = this.params.manualCapture;
    this.saveLabel = this.params.saveLabel;
    this.reloadLabel = this.params.reloadLabel;
    this.cancelLabel = this.params.cancelLabel;
    this.topInsetPx = this.params.topInsetPx;
    this.bottomInsetPx = this.params.bottomInsetPx;
    this.veiled = this.params.veiled;
    this.params.onStateChange = (
      title: string,
      hostText: string,
      dark: boolean,
      manualCapture: boolean,
      saveLabel: string,
      reloadLabel: string,
      cancelLabel: string,
      topPx: number,
      bottomPx: number,
      veiled: boolean,
    ): void => {
      this.barTitle = title;
      this.hostText = hostText;
      this.darkTheme = dark;
      this.manualCapture = manualCapture;
      this.saveLabel = saveLabel;
      this.reloadLabel = reloadLabel;
      this.cancelLabel = cancelLabel;
      this.topInsetPx = topPx;
      this.bottomInsetPx = bottomPx;
      this.veiled = veiled;
    };
  }

  aboutToDisappear(): void {
    this.params.onStateChange = null;
    this.params.nodeController.detach();
  }

  build(): void {
    Column() {
      Row() {
        Column({ space: 1 }) {
          Text(this.barTitle)
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor(this.darkTheme ? '#FFF4F1EB' : '#FF25241F')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          if (this.hostText.length > 0) {
            Text(this.hostText)
              .fontSize(11)
              .fontColor(this.darkTheme ? '#FF9E9990' : '#FF6E6A62')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .padding({ left: 16, right: 8 })

        Button({ type: ButtonType.Circle, stateEffect: true }) {
          Text('↻')
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.darkTheme ? '#FF9E9990' : '#FF6E6A62')
        }
        .width(38)
        .height(38)
        .backgroundColor(Color.Transparent)
        .onClick((): void => {
          this.params.onUserReload();
        })

        Button({ type: ButtonType.Circle, stateEffect: true }) {
          Text('✕')
            .fontSize(15)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.darkTheme ? '#FF9E9990' : '#FF6E6A62')
        }
        .width(38)
        .height(38)
        .backgroundColor(Color.Transparent)
        .onClick((): void => {
          this.params.onUserClose();
        })
      }
      .width('100%')
      .height(54)
      .alignItems(VerticalAlign.Center)
      .backgroundColor(this.darkTheme ? '#FF191919' : '#FFEEECE7')
      .border({
        width: { bottom: 1 },
        color: this.darkTheme ? '#1FFFFFFF' : '#1F3C3830',
      })
      .padding({ right: 6 })

      Stack({ alignContent: Alignment.Center }) {
        NodeContainer(this.params.nodeController)
          .width('100%')
          .height('100%')
        if (this.veiled) {
          Column() {
            LoadingProgress()
              .width(28)
              .height(28)
              .color(this.darkTheme ? '#FF9E9990' : '#FF6E6A62')
          }
          .width('100%')
          .height('100%')
          .justifyContent(FlexAlign.Center)
          .alignItems(HorizontalAlign.Center)
          .backgroundColor(this.darkTheme ? '#FF191919' : '#FFEEECE7')
        }
      }
      .width('100%')
      .layoutWeight(1)
      .backgroundColor(this.darkTheme ? '#FF191919' : '#FFEEECE7')

      if (this.manualCapture) {
        Row({ space: 10 }) {
          Button({ type: ButtonType.Normal, stateEffect: true }) {
            Text(this.cancelLabel.length > 0 ? this.cancelLabel : '✕')
              .fontSize(14)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.darkTheme ? '#FFF4F1EB' : '#FF25241F')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .height(40)
          .padding({ left: 16, right: 16 })
          .borderRadius(12)
          .backgroundColor(this.darkTheme ? '#FF2A2A2A' : '#FFE1DED7')
          .onClick((): void => {
            this.params.onUserClose();
          })

          Button({ type: ButtonType.Normal, stateEffect: true }) {
            Text(this.saveLabel.length > 0 ? this.saveLabel : '✓')
              .fontSize(14)
              .fontWeight(FontWeight.Bold)
              .fontColor(this.darkTheme ? '#FF191919' : '#FFF4F1EB')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
          }
          .height(40)
          .layoutWeight(1)
          .padding({ left: 16, right: 16 })
          .borderRadius(12)
          .backgroundColor(this.darkTheme ? '#FFF4F1EB' : '#FF25241F')
          .onClick((): void => {
            this.params.onUserConfirm();
          })
        }
        .width('100%')
        .padding({ left: 14, right: 14, top: 10, bottom: 10 })
        .backgroundColor(this.darkTheme ? '#FF191919' : '#FFEEECE7')
        .border({
          width: { top: 1 },
          color: this.darkTheme ? '#1FFFFFFF' : '#1F3C3830',
        })
      }
    }
    .width(this.manualCapture ? '94%' : '92%')
    .height(this.manualCapture ? '80%' : '56%')
    .constraintSize({
      minWidth: 288,
      maxWidth: this.manualCapture ? 520 : 400,
      minHeight: this.manualCapture ? 360 : 320,
      maxHeight: this.manualCapture ? 620 : 420,
    })
    .margin({
      top: px2vp(this.topInsetPx) + 12,
      bottom: px2vp(this.bottomInsetPx) + 12,
      left: 12,
      right: 12,
    })
    .borderRadius(22)
    .clip(true)
    .border({
      width: 1,
      color: this.darkTheme ? '#1FFFFFFF' : '#1F3C3830',
    })
    .backgroundColor(this.darkTheme ? '#FF191919' : '#FFEEECE7')
    .shadow({
      radius: 28,
      color: this.darkTheme ? '#73000000' : '#2E1C1B18',
      offsetX: 0,
      offsetY: this.darkTheme ? 12 : 10,
    })
  }
}

@Builder
function buildBrowserFetchModal(params: BfModalDialogParams): void {
  BrowserFetchModalView({ params: params })
}

class ActiveBfSession {
  readonly sourceId: string;
  readonly uiContext: UIContext;
  webNode: BuilderNode<[BfWebHostParams]> | null;
  readonly host: BfWebHostParams;
  dialogContent: ComponentContent<BfModalDialogParams> | null = null;
  dialogParams: BfModalDialogParams | null = null;
  nodeController: BfWebNodeController | null = null;
  dialogOpen: boolean = false;
  dialogGen: number = 0;
  disposed: boolean = false;
  inFlightOps: number = 0;
  idleTimer: number | undefined = undefined;
  lastUsedAt: number = Date.now();

  constructor(
    sourceId: string,
    uiContext: UIContext,
    webNode: BuilderNode<[BfWebHostParams]>,
    host: BfWebHostParams,
  ) {
    this.sourceId = sourceId;
    this.uiContext = uiContext;
    this.webNode = webNode;
    this.host = host;
  }
}

const bfSessions: Map<string, ActiveBfSession> = new Map<string, ActiveBfSession>();

function touchBfSession(session: ActiveBfSession): void {
  session.lastUsedAt = Date.now();
  if (bfSessions.get(session.sourceId) === session) {
    bfSessions.delete(session.sourceId);
    bfSessions.set(session.sourceId, session);
  }
}

function clearIdleTimer(session: ActiveBfSession): void {
  if (session.idleTimer !== undefined) {
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
}

function activateBfSession(session: ActiveBfSession): void {
  clearIdleTimer(session);
  if (session.disposed || !session.host.controllerAttached) {
    return;
  }
  if (session.host.hibernated) {
    try {
      session.host.controller.onActive();
      session.host.hibernated = false;
    } catch (_e) {
      // Best-effort wake.
    }
  }
}

function hibernateBfSessionIfIdle(session: ActiveBfSession, force: boolean): void {
  clearIdleTimer(session);
  if (session.disposed || !session.host.controllerAttached) {
    return;
  }
  if (session.host.visibleInteractive || session.dialogOpen || session.inFlightOps > 0) {
    return;
  }
  if (!force && session.host.loadingMainFrame) {
    return;
  }
  if (force) {
    session.host.loadingMainFrame = false;
  }
  if (!session.host.hibernated) {
    try {
      session.host.controller.onInactive();
      session.host.hibernated = true;
    } catch (_e) {
      // Best-effort hibernate.
    }
  }
}

function scheduleIdleHibernate(
  session: ActiveBfSession,
  delayMs: number = BF_IDLE_HIBERNATE_MS,
  forceOnTimeout: boolean = false,
): void {
  clearIdleTimer(session);
  if (session.disposed || session.host.visibleInteractive || session.dialogOpen || session.inFlightOps > 0) {
    return;
  }
  session.idleTimer = setTimeout((): void => {
    session.idleTimer = undefined;
    hibernateBfSessionIfIdle(session, forceOnTimeout);
  }, delayMs);
}

async function closeVerificationDialog(
  session: ActiveBfSession,
  keepActiveOffscreen: boolean,
): Promise<void> {
  session.dialogGen += 1;
  const wasOpen: boolean = session.dialogOpen;
  const content: ComponentContent<BfModalDialogParams> | null = session.dialogContent;
  const nc: BfWebNodeController | null = session.nodeController;
  const dp: BfModalDialogParams | null = session.dialogParams;
  session.dialogOpen = false;
  session.dialogContent = null;
  session.nodeController = null;
  session.dialogParams = null;

  if (dp !== null) {
    dp.setVeiled(true);
    dp.onStateChange = null;
  }
  if (nc !== null) {
    nc.detach();
  }
  if (wasOpen && content !== null) {
    try {
      await session.uiContext.getPromptAction().closeCustomDialog(content);
    } catch (_e) {
      // Ignore close error if dialog was already dismissed.
    }
  }
  if (content !== null) {
    try {
      content.dispose();
    } catch (_e) {
      // Ignore dispose race.
    }
  }
  if (
    keepActiveOffscreen &&
    !session.disposed &&
    !session.host.userCancelled &&
    session.host.controllerAttached
  ) {
    try {
      session.host.controller.onActive();
      session.host.hibernated = false;
    } catch (_e) {
      // Keep offscreen ArkWeb responsive while post-challenge load/eval completes.
    }
  }
}

function handleUserClose(sourceId: string): void {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed) {
    return;
  }
  session.host.userCancelled = true;
  session.host.visibleInteractive = false;
  session.host.loadingMainFrame = false;
  if (session.host.controllerAttached) {
    try {
      session.host.controller.stop();
    } catch (_e) {
      // Ignore stop error on user close.
    }
  }
  void closeVerificationDialog(session, false).then((): void => {
    hibernateBfSessionIfIdle(session, true);
  });
}

function handleUserConfirm(sourceId: string): void {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed) {
    return;
  }
  session.host.userConfirmed = true;
  session.host.visibleInteractive = false;
  void closeVerificationDialog(session, true).then((): void => {
    scheduleIdleHibernate(session, BF_IDLE_HIBERNATE_MS, false);
  });
}

function handleUserReload(sourceId: string): void {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed || !session.host.controllerAttached) {
    return;
  }
  try {
    const cur: string = safeGetUrl(session.host);
    if (cur.length > 0 && cur !== 'about:blank') {
      session.host.controller.refresh();
    } else if (session.host.initialUrl.length > 0) {
      session.host.controller.loadUrl(session.host.initialUrl);
    }
  } catch (_e) {
    // Ignore transient reload error.
  }
}

function handleHostUpdate(sourceId: string, hostText: string): void {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed || session.dialogParams === null) {
    return;
  }
  if (hostText.length > 0 && session.dialogParams.hostText !== hostText) {
    session.dialogParams.hostText = hostText;
    session.dialogParams.notifyUiState();
  }
}

function handleAutoHide(sourceId: string): void {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed) {
    return;
  }
  void closeVerificationDialog(session, true).then((): void => {
    scheduleIdleHibernate(session, BF_NAV_FALLBACK_HIBERNATE_MS, true);
  });
}

function handlePageStart(sourceId: string): void {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed) {
    return;
  }
  activateBfSession(session);
  if (!session.host.visibleInteractive && !session.dialogOpen) {
    scheduleIdleHibernate(session, BF_NAV_FALLBACK_HIBERNATE_MS, true);
  }
}

function handleLoadSettled(sourceId: string): void {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed) {
    return;
  }
  scheduleIdleHibernate(session, BF_IDLE_HIBERNATE_MS, false);
}

async function teardownSession(session: ActiveBfSession): Promise<void> {
  session.disposed = true;
  clearIdleTimer(session);
  session.host.visibleInteractive = false;
  session.host.pendingUrl = '';
  session.host.pendingCookiesJson = '';
  session.host.loadingMainFrame = false;

  await closeVerificationDialog(session, false);

  if (session.host.controllerAttached) {
    try {
      session.host.controller.stop();
    } catch (_e) {
      // Ignore stop error during teardown.
    }
    try {
      session.host.controller.onInactive();
    } catch (_e) {
      // Ignore inactive error during teardown.
    }
    try {
      session.host.controller.loadUrl('about:blank');
    } catch (_e) {
      // Ignore teardown load error.
    }
  }
  session.host.controllerAttached = false;
  session.host.hibernated = true;

  const webNode: BuilderNode<[BfWebHostParams]> | null = session.webNode;
  session.webNode = null;
  if (webNode !== null) {
    try {
      webNode.dispose();
    } catch (_e) {
      // Ignore dispose race.
    }
  }
}

async function evictExcessBfSessions(keepSourceId: string): Promise<void> {
  while (bfSessions.size >= MAX_BF_SESSIONS) {
    const candidates: ActiveBfSession[] = [];
    bfSessions.forEach((candidate: ActiveBfSession, key: string): void => {
      if (key !== keepSourceId && !candidate.host.visibleInteractive && !candidate.dialogOpen) {
        candidates.push(candidate);
      }
    });
    if (candidates.length === 0) {
      break;
    }
    let target: ActiveBfSession = candidates[0];
    for (let i: number = 0; i < candidates.length; i++) {
      if (candidates[i].inFlightOps === 0) {
        target = candidates[i];
        break;
      }
    }
    bfSessions.delete(target.sourceId);
    await teardownSession(target);
  }
}

export function hibernateAllOhosBrowserFetch(): void {
  bfSessions.forEach((session: ActiveBfSession): void => {
    hibernateBfSessionIfIdle(session, true);
  });
}

export async function clearOhosBrowserFetch(sourceId: string): Promise<void> {
  const targets: ActiveBfSession[] = [];
  if (sourceId.length > 0) {
    const existing: ActiveBfSession | undefined = bfSessions.get(sourceId);
    if (existing !== undefined) {
      bfSessions.delete(sourceId);
      targets.push(existing);
    }
  } else {
    bfSessions.forEach((s: ActiveBfSession): void => {
      targets.push(s);
    });
    bfSessions.clear();
  }
  for (let i: number = 0; i < targets.length; i++) {
    await teardownSession(targets[i]);
  }
  try {
    webview.WebCookieManager.clearAllCookiesSync(true);
  } catch (_err) {
    // Ignore cookie clear error when no incognito store initialized.
  }
}

export async function bfNavigate(
  win: window.Window,
  payload: BfNavigatePayload,
): Promise<string> {
  const sourceId: string = payload.sourceId || '';
  const allowAnyHttpsNav: boolean = payload.allowAnyHttpsNav === true;
  if (sourceId.length === 0 || !bfUrlAllowed(payload.url, payload.allowedOrigins, true, allowAnyHttpsNav)) {
    return JSON.stringify(new BfNavResult('', 0, 0, 'error.sourceBrowserFetchFailed'));
  }

  const insets: AvoidInsets = readAvoidInsets(win);
  const existing: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (existing !== undefined && !existing.disposed && existing.webNode !== null) {
    touchBfSession(existing);
    activateBfSession(existing);
    const h: BfWebHostParams = existing.host;
    const beforeSeq: number = h.loadSeq;
    h.allowedOrigins = payload.allowedOrigins;
    h.allowAnyHttpsNav = allowAnyHttpsNav;
    h.manualCapture = false;
    h.initialUrl = payload.url;
    h.barTitle = payload.title;
    h.topInsetPx = insets.topPx;
    h.bottomInsetPx = insets.bottomPx;
    h.userCancelled = false;
    h.userConfirmed = false;
    h.autoHiddenOnNav = false;
    h.lastStatus = 0;
    h.loadError = '';
    h.loadingMainFrame = true;
    if (existing.dialogParams !== null) {
      existing.dialogParams.barTitle = payload.title;
      existing.dialogParams.hostText = bfSafeHost(payload.url);
      existing.dialogParams.topInsetPx = insets.topPx;
      existing.dialogParams.bottomInsetPx = insets.bottomPx;
      existing.dialogParams.notifyUiState();
    }
    if (h.controllerAttached) {
      h.pendingUrl = '';
      h.pendingCookiesJson = '';
      applyCookiesJson(payload.url, payload.cookiesJson || '');
      try {
        h.controller.loadUrl(payload.url);
      } catch (_e) {
        h.loadError = 'error.sourceBrowserFetchFailed';
        h.loadingMainFrame = false;
      }
    } else {
      h.pendingUrl = payload.url;
      h.pendingCookiesJson = payload.cookiesJson || '';
    }
    if (h.loadError.length > 0) {
      scheduleIdleHibernate(existing, BF_IDLE_HIBERNATE_MS, false);
    } else if (!h.visibleInteractive && !existing.dialogOpen) {
      scheduleIdleHibernate(existing, BF_NAV_FALLBACK_HIBERNATE_MS, true);
    }
    const errStr: string | null = h.loadError.length > 0 ? h.loadError : null;
    return JSON.stringify(new BfNavResult(safeGetUrl(h), h.lastStatus, beforeSeq, errStr));
  }

  if (existing !== undefined) {
    bfSessions.delete(sourceId);
    await teardownSession(existing);
  }

  await evictExcessBfSessions(sourceId);

  const uiContext: UIContext = win.getUIContext();
  const controller: webview.WebviewController = new webview.WebviewController();
  const host: BfWebHostParams = new BfWebHostParams(
    payload.title,
    payload.allowedOrigins,
    insets.topPx,
    insets.bottomPx,
    controller,
    (): void => {
      handleAutoHide(sourceId);
    },
    (): void => {
      handlePageStart(sourceId);
    },
    (): void => {
      handleLoadSettled(sourceId);
    },
    (hostText: string): void => {
      handleHostUpdate(sourceId, hostText);
    },
  );
  host.allowAnyHttpsNav = allowAnyHttpsNav;
  host.initialUrl = payload.url;
  host.pendingUrl = payload.url;
  host.pendingCookiesJson = payload.cookiesJson || '';
  host.loadingMainFrame = true;

  const renderOptions: RenderOptions = {
    selfIdealSize: { width: 390, height: 720 },
  };
  const webNode: BuilderNode<[BfWebHostParams]> = new BuilderNode<[BfWebHostParams]>(
    uiContext,
    renderOptions,
  );
  const session: ActiveBfSession = new ActiveBfSession(sourceId, uiContext, webNode, host);
  bfSessions.set(sourceId, session);

  try {
    webNode.build(wrapBuilder<[BfWebHostParams]>(buildOffscreenBfWeb), host);
  } catch (_buildErr) {
    if (bfSessions.get(sourceId) === session) {
      bfSessions.delete(sourceId);
    }
    await teardownSession(session);
    return JSON.stringify(new BfNavResult('', 0, 0, 'error.sourceBrowserFetchFailed'));
  }

  if (host.loadError.length > 0) {
    scheduleIdleHibernate(session, BF_IDLE_HIBERNATE_MS, false);
  } else {
    scheduleIdleHibernate(session, BF_NAV_FALLBACK_HIBERNATE_MS, true);
  }

  const errStr: string | null = host.loadError.length > 0 ? host.loadError : null;
  return JSON.stringify(new BfNavResult(safeGetUrl(host), host.lastStatus, 0, errStr));
}

export async function bfEval(sourceId: string, script: string): Promise<string> {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed || session.webNode === null) {
    return JSON.stringify(new BfEvalResult('', 0, null, 0, false, 'error.sourceBrowserFetchFailed'));
  }
  touchBfSession(session);
  const host: BfWebHostParams = session.host;
  if (host.userCancelled || host.userConfirmed) {
    const errStr: string | null = host.loadError.length > 0 ? host.loadError : null;
    return JSON.stringify(
      new BfEvalResult(
        safeGetUrl(host),
        host.lastStatus,
        null,
        host.loadSeq,
        host.userCancelled,
        errStr,
        host.autoHiddenOnNav,
        host.userConfirmed,
      ),
    );
  }
  if (!host.controllerAttached) {
    const errStr: string | null = host.loadError.length > 0 ? host.loadError : null;
    return JSON.stringify(
      new BfEvalResult(
        safeGetUrl(host),
        host.lastStatus,
        null,
        host.loadSeq,
        false,
        errStr,
        host.autoHiddenOnNav,
        false,
      ),
    );
  }

  session.inFlightOps += 1;
  activateBfSession(session);
  let evalValue: string | null = null;
  try {
    const rawRes: string = await host.controller.runJavaScript(script);
    evalValue = unwrapJsResult(rawRes);
  } catch (_e) {
    evalValue = null;
  } finally {
    session.inFlightOps = Math.max(0, session.inFlightOps - 1);
    if (!session.disposed && !host.visibleInteractive && !session.dialogOpen) {
      scheduleIdleHibernate(
        session,
        host.loadingMainFrame ? BF_NAV_FALLBACK_HIBERNATE_MS : BF_IDLE_HIBERNATE_MS,
        host.loadingMainFrame,
      );
    }
  }

  const nativeUrl: string = safeGetUrl(host);
  const errStr: string | null = host.loadError.length > 0 ? host.loadError : null;
  return JSON.stringify(
    new BfEvalResult(
      nativeUrl,
      host.lastStatus,
      evalValue,
      host.loadSeq,
      host.userCancelled,
      errStr,
      host.autoHiddenOnNav,
      host.userConfirmed,
    ),
  );
}

export async function bfSetVisible(
  win: window.Window,
  sourceId: string,
  visible: boolean,
  title: string,
  dark: boolean,
  manualCapture: boolean,
  saveLabel: string,
  reloadLabel: string,
  cancelLabel: string,
): Promise<boolean> {
  const session: ActiveBfSession | undefined = bfSessions.get(sourceId);
  if (session === undefined || session.disposed || session.webNode === null) {
    return !visible;
  }
  touchBfSession(session);

  if (!visible) {
    session.host.visibleInteractive = false;
    await closeVerificationDialog(session, true);
    scheduleIdleHibernate(
      session,
      session.host.loadingMainFrame ? BF_NAV_FALLBACK_HIBERNATE_MS : BF_IDLE_HIBERNATE_MS,
      session.host.loadingMainFrame,
    );
    return true;
  }

  const othersToClose: ActiveBfSession[] = [];
  bfSessions.forEach((other: ActiveBfSession, key: string): void => {
    if (key !== sourceId && (other.host.visibleInteractive || other.dialogOpen)) {
      othersToClose.push(other);
    }
  });
  for (let i: number = 0; i < othersToClose.length; i++) {
    const other: ActiveBfSession = othersToClose[i];
    other.host.userCancelled = true;
    other.host.visibleInteractive = false;
    other.host.loadingMainFrame = false;
    if (other.host.controllerAttached) {
      try {
        other.host.controller.stop();
      } catch (_e) {
        // Ignore stop error while cancelling superseded challenge.
      }
    }
    await closeVerificationDialog(other, false);
    hibernateBfSessionIfIdle(other, true);
  }

  if (session.disposed || session.webNode === null) {
    return false;
  }

  const insets: AvoidInsets = readAvoidInsets(win);
  session.host.topInsetPx = insets.topPx;
  session.host.bottomInsetPx = insets.bottomPx;
  session.host.userCancelled = false;
  session.host.userConfirmed = false;
  session.host.autoHiddenOnNav = false;
  session.host.darkTheme = dark;
  session.host.manualCapture = manualCapture;
  if (title.length > 0) {
    session.host.barTitle = title;
  }
  session.host.visibleInteractive = true;
  activateBfSession(session);

  const hostText: string = bfSafeHost(safeGetUrl(session.host) || session.host.initialUrl);

  if (session.dialogOpen && session.dialogParams !== null) {
    session.dialogParams.barTitle = session.host.barTitle;
    session.dialogParams.hostText = hostText;
    session.dialogParams.darkTheme = dark;
    session.dialogParams.manualCapture = manualCapture;
    session.dialogParams.saveLabel = saveLabel;
    session.dialogParams.reloadLabel = reloadLabel;
    session.dialogParams.cancelLabel = cancelLabel;
    session.dialogParams.topInsetPx = insets.topPx;
    session.dialogParams.bottomInsetPx = insets.bottomPx;
    session.dialogParams.setVeiled(false);
    return true;
  }

  if (session.nodeController !== null) {
    session.nodeController.detach();
    session.nodeController = null;
  }

  const openGen: number = ++session.dialogGen;
  const nodeController: BfWebNodeController = new BfWebNodeController();
  nodeController.attach(session.webNode);
  const dialogParams: BfModalDialogParams = new BfModalDialogParams(
    session.host.barTitle,
    hostText,
    dark,
    manualCapture,
    saveLabel,
    reloadLabel,
    cancelLabel,
    insets.topPx,
    insets.bottomPx,
    nodeController,
    (): void => {
      handleUserClose(sourceId);
    },
    (): void => {
      handleUserConfirm(sourceId);
    },
    (): void => {
      handleUserReload(sourceId);
    },
  );
  const content: ComponentContent<BfModalDialogParams> =
    new ComponentContent<BfModalDialogParams>(
      session.uiContext,
      wrapBuilder(buildBrowserFetchModal),
      dialogParams,
    );
  session.dialogOpen = true;
  session.dialogContent = content;
  session.dialogParams = dialogParams;
  session.nodeController = nodeController;

  try {
    await session.uiContext.getPromptAction().openCustomDialog(content, {
      alignment: DialogAlignment.Center,
      isModal: true,
      autoCancel: false,
      maskColor: dark ? '#8C000000' : '#4D1C1B18',
      onWillDismiss: (action: DismissDialogAction): void => {
        if (action.reason === DismissReason.TOUCH_OUTSIDE) {
          return;
        }
        if (session.dialogGen !== openGen) {
          action.dismiss();
          return;
        }
        session.dialogGen += 1;
        session.host.userCancelled = true;
        session.host.visibleInteractive = false;
        session.host.loadingMainFrame = false;
        session.dialogOpen = false;
        const toDispose: ComponentContent<BfModalDialogParams> | null = session.dialogContent;
        const nc: BfWebNodeController | null = session.nodeController;
        const dp: BfModalDialogParams | null = session.dialogParams;
        session.dialogContent = null;
        session.nodeController = null;
        session.dialogParams = null;
        if (dp !== null) {
          dp.setVeiled(true);
          dp.onStateChange = null;
        }
        if (nc !== null) {
          nc.detach();
        }
        if (session.host.controllerAttached) {
          try {
            session.host.controller.stop();
          } catch (_e) {
            // Ignore stop failure during dismiss.
          }
        }
        hibernateBfSessionIfIdle(session, true);
        action.dismiss();
        if (toDispose !== null) {
          setTimeout((): void => {
            try {
              toDispose.dispose();
            } catch (_e) {
              // Ignore dispose race.
            }
          }, 160);
        }
      },
    });
  } catch (_openErr) {
    if (session.dialogGen === openGen) {
      session.dialogGen += 1;
      session.dialogOpen = false;
      session.dialogContent = null;
      session.dialogParams = null;
      session.nodeController = null;
      session.host.visibleInteractive = false;
    }
    nodeController.detach();
    try {
      content.dispose();
    } catch (_e) {
      // Ignore dispose race.
    }
    scheduleIdleHibernate(session, BF_IDLE_HIBERNATE_MS, false);
    return false;
  }

  if (session.disposed || session.dialogGen !== openGen || !session.host.visibleInteractive) {
    nodeController.detach();
    try {
      await session.uiContext.getPromptAction().closeCustomDialog(content);
    } catch (_e) {
      // Ignore close error on superseded open.
    }
    try {
      content.dispose();
    } catch (_e) {
      // Ignore dispose race.
    }
    return false;
  }

  if (session.host.controllerAttached) {
    try {
      session.host.controller.onActive();
      session.host.hibernated = false;
    } catch (_e) {
      // Best-effort ensure active once visible.
    }
  }
  return true;
}

export function bfCookies(_sourceId: string, targetUrl: string): string {
  const parsed: ParsedBfUrl | null = bfParseUrl(targetUrl);
  if (parsed === null || parsed.scheme !== 'https' || bfIsBlockedHost(parsed.host)) {
    return '{}';
  }
  const entries: Map<string, string> = new Map<string, string>();
  try {
    const raw: string = webview.WebCookieManager.fetchCookieSync(targetUrl, true);
    if (raw.length > 0) {
      const parts: string[] = raw.split(';');
      for (let i: number = 0; i < parts.length; i++) {
        const item: string = parts[i].trim();
        const eq: number = item.indexOf('=');
        if (eq <= 0) {
          continue;
        }
        const name: string = item.slice(0, eq).trim();
        const val: string = item.slice(eq + 1).trim();
        if (name.length > 0 && val.length > 0) {
          entries.set(name, val);
        }
      }
    }
  } catch (_e) {
    // Return empty JSON object if incognito cookie store is unavailable.
  }
  return encodeStringMapJson(entries);
}
`;

const WINDOW_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeLifecycleEvent,
  BridgePluginContext,
  BridgePluginHookContext,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import common from '@ohos.app.ability.common';
import window from '@ohos.window';
import { ApplicationStateChangeCallback } from '@kit.AbilityKit';
import { deviceInfo } from '@kit.BasicServicesKit';
import {
  bfCookies,
  BfCookiesPayload,
  bfEval,
  BfEvalPayload,
  BfEvalResult,
  bfNavigate,
  BfNavigatePayload,
  BfNavResult,
  bfSetVisible,
  BfSetVisiblePayload,
  clearOhosBrowserFetch,
  hibernateAllOhosBrowserFetch,
} from './BrowserFetchSheet';

const ORIENTATION_REQUEST_TYPE = 'hghubx.window.OrientationRequest';
const IMMERSIVE_REQUEST_TYPE = 'hghubx.window.ImmersiveRequest';
const SYSTEM_BAR_THEME_REQUEST_TYPE = 'hghubx.window.SystemBarThemeRequest';
const BF_NAVIGATE_REQUEST_TYPE = 'hghubx.window.BfNavigateRequest';
const BF_EVAL_REQUEST_TYPE = 'hghubx.window.BfEvalRequest';
const BF_SET_VISIBLE_REQUEST_TYPE = 'hghubx.window.BfSetVisibleRequest';
const BF_COOKIES_REQUEST_TYPE = 'hghubx.window.BfCookiesRequest';
const BF_JSON_RESPONSE_TYPE = 'hghubx.window.BfJsonResponse';
const BROWSER_FETCH_CLEAR_REQUEST_TYPE = 'hghubx.window.BrowserFetchClearRequest';
const DEEP_LINK_EVENT_TYPE = 'hghubx.window.DeepLinkEvent';
const WINDOW_ACK_TYPE = 'hghubx.window.AckResponse';
const MAX_DEEP_LINK_CHARS = 8192;

interface OrientationRequest {
  landscape: boolean;
}

interface ImmersiveRequest {
  enabled: boolean;
}

interface SystemBarThemeRequest {
  dark: boolean;
}

class WindowAckResponse {
  readonly ok: boolean;

  constructor(ok: boolean) {
    this.ok = ok;
  }
}

interface BrowserFetchClearRequest {
  sourceId: string;
}

class BfJsonResponse {
  readonly resultJson: string;

  constructor(resultJson: string) {
    this.resultJson = resultJson;
  }
}

class DeepLinkEvent {
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }
}

let activeDeepLinkContext: BridgePluginContext | null = null;
let pendingDeepLink: string | null = null;

function normalizeOhosDeepLink(rawUri?: string): string | null {
  if (typeof rawUri !== 'string') {
    return null;
  }
  const trimmed: string = rawUri.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_DEEP_LINK_CHARS) {
    return null;
  }
  if (!trimmed.toLowerCase().startsWith('hghubx://')) {
    return null;
  }
  return trimmed;
}

function sendDeepLinkToNative(context: BridgePluginContext, url: string): boolean {
  try {
    if (!context.isActive()) {
      return false;
    }
    const event = new DeepLinkEvent(url);
    context.invokeNativeSync(
      'deep-link',
      DEEP_LINK_EVENT_TYPE,
      WINDOW_ACK_TYPE,
      event as ESObject,
    );
    return true;
  } catch (_err) {
    return false;
  }
}

function flushPendingDeepLink(context: BridgePluginContext): void {
  const queued: string | null = pendingDeepLink;
  if (queued === null) {
    return;
  }
  if (sendDeepLinkToNative(context, queued) && pendingDeepLink === queued) {
    pendingDeepLink = null;
  }
}

export function dispatchOhosDeepLink(rawUri?: string): void {
  const normalized: string | null = normalizeOhosDeepLink(rawUri);
  if (normalized === null) {
    return;
  }
  const context: BridgePluginContext | null = activeDeepLinkContext;
  if (context !== null && sendDeepLinkToNative(context, normalized)) {
    pendingDeepLink = null;
    return;
  }
  pendingDeepLink = normalized;
}

export class WindowBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.window';
  readonly requires: BridgeContextRequirement[] = ['ability'];
  private orientationToken: number = 0;
  private immersiveToken: number = 0;
  private themeToken: number = 0;
  private lastBarDark: boolean | undefined = undefined;
  private restoreTimer: number | undefined = undefined;
  private boundDeepLinkContext: BridgePluginContext | null = null;
  private appStateCallback: ApplicationStateChangeCallback | null = null;
  private registeredAppContext: common.ApplicationContext | null = null;

  onInstall(_context: BridgePluginHookContext): void {
    try {
      const pluginContext: BridgePluginContext = this.getContext();
      this.boundDeepLinkContext = pluginContext;
      activeDeepLinkContext = pluginContext;
      flushPendingDeepLink(pluginContext);
    } catch (_err) {
      // Context unavailable during install; keep pending deep link queued.
    }
  }

  onLifecycle(event: BridgeLifecycleEvent, _context: BridgePluginHookContext): void {
    if (
      event.kind === 'ability-create' ||
      event.kind === 'window-stage-create' ||
      event.kind === 'ui-context-ready'
    ) {
      if (this.boundDeepLinkContext !== null) {
        flushPendingDeepLink(this.boundDeepLinkContext);
      }
    }
  }

  private clearRestoreTimer(): void {
    if (this.restoreTimer !== undefined) {
      clearTimeout(this.restoreTimer);
      this.restoreTimer = undefined;
    }
  }

  private ensureBfAppStateListener(abilityContext: common.UIAbilityContext): void {
    if (this.appStateCallback !== null) {
      return;
    }
    try {
      const appCtx: common.ApplicationContext = abilityContext.getApplicationContext();
      const cb: ApplicationStateChangeCallback = {
        onApplicationForeground: (): void => {},
        onApplicationBackground: (): void => {
          hibernateAllOhosBrowserFetch();
        },
      };
      appCtx.on('applicationStateChange', cb);
      this.appStateCallback = cb;
      this.registeredAppContext = appCtx;
    } catch (_err) {
      this.appStateCallback = null;
      this.registeredAppContext = null;
    }
  }

  private unregisterBfAppStateListener(): void {
    const appCtx: common.ApplicationContext | null = this.registeredAppContext;
    const cb: ApplicationStateChangeCallback | null = this.appStateCallback;
    this.registeredAppContext = null;
    this.appStateCallback = null;
    if (appCtx !== null && cb !== null) {
      try {
        appCtx.off('applicationStateChange', cb);
      } catch (_err) {
        // Ignore unregistration failures during teardown.
      }
    }
  }

  private async restoreAutoRotation(token: number, context: BridgeCallContext): Promise<void> {
    try {
      const currentWin = await window.getLastWindow(context.abilityContext);
      if (token !== this.orientationToken) {
        return;
      }
      await currentWin.setPreferredOrientation(window.Orientation.AUTO_ROTATION_RESTRICTED);
    } catch (_err) {
      // HarmonyOS PC / floating / split-screen windows may reject orientation requests.
    }
  }

  private async applySystemBarColors(win: window.Window, dark: boolean): Promise<boolean> {
    const contentColor: string = dark ? '#FFFFFFFF' : '#FF000000';
    const bgColor: string = dark ? '#FF121212' : '#FFEEECE7';
    let applied: boolean = false;
    try {
      await win.setWindowSystemBarProperties({
        statusBarColor: '#00000000',
        statusBarContentColor: contentColor,
        navigationBarColor: '#00000000',
        navigationBarContentColor: contentColor,
      });
      applied = true;
    } catch (_barErr) {
      // HarmonyOS PC / floating / split-screen windows may reject system bar updates.
    }
    try {
      await win.setWindowBackgroundColor(bgColor);
      if (deviceInfo.sdkApiVersion >= 20) {
        try {
          await win.setWindowContainerColor(bgColor, bgColor);
        } catch (_containerErr) {
          // Expected on non-2in1 devices or older runtimes.
        }
      }
      applied = true;
    } catch (_bgErr) {
      // Best-effort window background update.
    }
    return applied;
  }

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (action === 'set-orientation') {
      if (
        payload.typeName !== ORIENTATION_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.set-orientation requires bridge type \${ORIENTATION_REQUEST_TYPE}\`);
      }
      const req = payload.value as OrientationRequest;
      const landscape: boolean = req.landscape === true;
      const token = ++this.orientationToken;
      this.clearRestoreTimer();
      try {
        const win = await window.getLastWindow(context.abilityContext);
        if (token !== this.orientationToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        if (landscape) {
          await win.setPreferredOrientation(window.Orientation.AUTO_ROTATION_LANDSCAPE);
        } else {
          await win.setPreferredOrientation(window.Orientation.PORTRAIT);
          if (token === this.orientationToken) {
            this.restoreTimer = setTimeout(() => {
              this.restoreTimer = undefined;
              if (token !== this.orientationToken) {
                return;
              }
              this.restoreAutoRotation(token, context);
            }, 450);
          }
        }
      } catch (_err) {
        // HarmonyOS PC / floating / split-screen windows may reject orientation requests with BusinessError.
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
      return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
    }

    if (action === 'set-immersive') {
      if (
        payload.typeName !== IMMERSIVE_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.set-immersive requires bridge type \${IMMERSIVE_REQUEST_TYPE}\`);
      }
      const req = payload.value as ImmersiveRequest;
      const enabled: boolean = req.enabled === true;
      const token = ++this.immersiveToken;
      try {
        const win = await window.getLastWindow(context.abilityContext);
        if (token !== this.immersiveToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        if (enabled) {
          await win.setWindowSystemBarEnable([]);
        } else {
          await win.setWindowSystemBarEnable(['status', 'navigation']);
        }
        if (token !== this.immersiveToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        try {
          await win.setSpecificSystemBarEnabled('navigationIndicator', !enabled);
        } catch (_indicatorErr) {
          // Best-effort gesture indicator toggle; safe no-op on 2in1/PC or split-screen.
        }
        if (!enabled && this.lastBarDark !== undefined && token === this.immersiveToken) {
          try {
            const contentColor: string = this.lastBarDark ? '#FFFFFFFF' : '#FF000000';
            await win.setWindowSystemBarProperties({
              statusBarColor: '#00000000',
              statusBarContentColor: contentColor,
              navigationBarColor: '#00000000',
              navigationBarContentColor: contentColor,
            });
          } catch (_reapplyErr) {
            // Best-effort restore after leaving immersive playback.
          }
        }
      } catch (_err) {
        // HarmonyOS PC / floating / split-screen windows may reject system bar updates with BusinessError.
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
      return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
    }

    if (action === 'set-system-bar-theme') {
      if (
        payload.typeName !== SYSTEM_BAR_THEME_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.set-system-bar-theme requires bridge type \${SYSTEM_BAR_THEME_REQUEST_TYPE}\`);
      }
      const req = payload.value as SystemBarThemeRequest;
      const dark: boolean = req.dark === true;
      this.lastBarDark = dark;
      const token = ++this.themeToken;
      try {
        const win = await window.getLastWindow(context.abilityContext);
        if (token !== this.themeToken) {
          return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
        }
        const applied = await this.applySystemBarColors(win, dark);
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(applied) };
      } catch (_err) {
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
    }

    if (action === 'bf-navigate') {
      if (
        payload.typeName !== BF_NAVIGATE_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.bf-navigate requires bridge type \${BF_NAVIGATE_REQUEST_TYPE}\`);
      }
      const req = payload.value as BfNavigatePayload;
      this.ensureBfAppStateListener(context.abilityContext);
      try {
        const win = await window.getLastWindow(context.abilityContext);
        const resultJson: string = await bfNavigate(win, req);
        return { typeName: BF_JSON_RESPONSE_TYPE, value: new BfJsonResponse(resultJson) };
      } catch (_err) {
        const fallback: string = JSON.stringify(
          new BfNavResult('', 0, 0, 'error.sourceBrowserFetchFailed'),
        );
        return { typeName: BF_JSON_RESPONSE_TYPE, value: new BfJsonResponse(fallback) };
      }
    }

    if (action === 'bf-eval') {
      if (
        payload.typeName !== BF_EVAL_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.bf-eval requires bridge type \${BF_EVAL_REQUEST_TYPE}\`);
      }
      const req = payload.value as BfEvalPayload;
      try {
        const resultJson: string = await bfEval(req.sourceId || '', req.script || '');
        return { typeName: BF_JSON_RESPONSE_TYPE, value: new BfJsonResponse(resultJson) };
      } catch (_err) {
        const fallback: string = JSON.stringify(
          new BfEvalResult('', 0, null, 0, false, 'error.sourceBrowserFetchFailed'),
        );
        return { typeName: BF_JSON_RESPONSE_TYPE, value: new BfJsonResponse(fallback) };
      }
    }

    if (action === 'bf-set-visible') {
      if (
        payload.typeName !== BF_SET_VISIBLE_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.bf-set-visible requires bridge type \${BF_SET_VISIBLE_REQUEST_TYPE}\`);
      }
      const req = payload.value as BfSetVisiblePayload;
      try {
        const win = await window.getLastWindow(context.abilityContext);
        const ok: boolean = await bfSetVisible(
          win,
          req.sourceId || '',
          req.visible === true,
          req.title || '',
          req.dark !== false,
          req.manualCapture === true,
          req.saveLabel || '',
          req.reloadLabel || '',
          req.cancelLabel || '',
        );
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(ok) };
      } catch (_err) {
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
    }

    if (action === 'bf-cookies') {
      if (
        payload.typeName !== BF_COOKIES_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.bf-cookies requires bridge type \${BF_COOKIES_REQUEST_TYPE}\`);
      }
      const req = payload.value as BfCookiesPayload;
      try {
        const resultJson: string = bfCookies(req.sourceId || '', req.url || '');
        return { typeName: BF_JSON_RESPONSE_TYPE, value: new BfJsonResponse(resultJson) };
      } catch (_err) {
        return { typeName: BF_JSON_RESPONSE_TYPE, value: new BfJsonResponse('{}') };
      }
    }

    if (action === 'clear-browser-fetch') {
      if (
        payload.typeName !== BROWSER_FETCH_CLEAR_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.window.clear-browser-fetch requires bridge type \${BROWSER_FETCH_CLEAR_REQUEST_TYPE}\`);
      }
      const req = payload.value as BrowserFetchClearRequest;
      try {
        await clearOhosBrowserFetch(req.sourceId || '');
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(true) };
      } catch (_err) {
        return { typeName: WINDOW_ACK_TYPE, value: new WindowAckResponse(false) };
      }
    }

    throw new Error(\`Unsupported hghubx.window action '\${action}'\`);
  }

  onClosing(_context: BridgePluginHookContext): void {
    this.orientationToken += 1;
    this.immersiveToken += 1;
    this.themeToken += 1;
    this.clearRestoreTimer();
    this.unregisterBfAppStateListener();
    hibernateAllOhosBrowserFetch();
    if (this.boundDeepLinkContext !== null && activeDeepLinkContext === this.boundDeepLinkContext) {
      activeDeepLinkContext = null;
    }
    this.boundDeepLinkContext = null;
  }

  async onDispose(_context: BridgePluginHookContext): Promise<void> {
    this.orientationToken += 1;
    this.immersiveToken += 1;
    this.themeToken += 1;
    this.clearRestoreTimer();
    this.unregisterBfAppStateListener();
    if (this.boundDeepLinkContext !== null && activeDeepLinkContext === this.boundDeepLinkContext) {
      activeDeepLinkContext = null;
    }
    this.boundDeepLinkContext = null;
    try {
      await clearOhosBrowserFetch('');
    } catch (_err) {
      // Ignore browser fetch teardown errors during plugin disposal.
    }
  }
}
`;

const HAPTIC_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import { vibrator } from '@kit.SensorServiceKit';

const HAPTIC_REQUEST_TYPE = 'hghubx.haptic.Request';
const HAPTIC_RESPONSE_TYPE = 'hghubx.haptic.Response';

interface HapticRequest {
  kind: string;
  level: string;
  durationMs: number;
  amplitude: number;
}

class HapticResponse {
  readonly ok: boolean;

  constructor(ok: boolean) {
    this.ok = ok;
  }
}

function pickPresetEffect(kind: string, level: string): string {
  if (kind === 'tick') {
    return level === 'strong' ? 'haptic.effect.sharp' : 'haptic.effect.soft';
  }
  if (kind === 'heavy' || level === 'strong') {
    return 'haptic.effect.hard';
  }
  if (kind === 'medium' || level === 'medium') {
    return 'haptic.effect.sharp';
  }
  return 'haptic.effect.soft';
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

export class HapticBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.haptic';
  readonly requires: BridgeContextRequirement[] = ['ability'];
  private readonly effectSupport: Map<string, boolean> = new Map();

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (!context.isActive()) {
      return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(false) };
    }
    if (action !== 'vibrate') {
      throw new Error(\`Unsupported hghubx.haptic action '\${action}'\`);
    }
    if (
      payload.typeName !== HAPTIC_REQUEST_TYPE ||
      payload.value === null ||
      typeof payload.value !== 'object'
    ) {
      throw new Error(\`hghubx.haptic.vibrate requires bridge type \${HAPTIC_REQUEST_TYPE}\`);
    }
    const req = payload.value as HapticRequest;
    const kind = typeof req.kind === 'string' ? req.kind : 'tap';
    const level = typeof req.level === 'string' ? req.level : 'medium';
    const durationMs = clampInt(req.durationMs, 1, 80, 12);
    const amplitude = clampInt(req.amplitude, 1, 255, 128);
    const intensity = clampInt((amplitude * 100) / 255, 1, 100, 50);
    const effectId = pickPresetEffect(kind, level);
    const attr: vibrator.VibrateAttribute = {
      id: 0,
      usage: 'touch',
    };

    try {
      let supported = this.effectSupport.get(effectId);
      if (supported === undefined) {
        try {
          supported = await vibrator.isSupportEffect(effectId);
        } catch (_supportErr) {
          supported = false;
        }
        this.effectSupport.set(effectId, supported);
      }
      if (supported) {
        const preset: vibrator.VibratePreset = {
          type: 'preset',
          effectId: effectId,
          count: 1,
          intensity: intensity,
        };
        await vibrator.startVibration(preset, attr);
        return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(true) };
      }
    } catch (_presetErr) {
      // Fall back to duration-based vibration below.
    }

    try {
      const timed: vibrator.VibrateTime = {
        type: 'time',
        duration: durationMs,
      };
      await vibrator.startVibration(timed, attr);
      return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(true) };
    } catch (_timeErr) {
      return { typeName: HAPTIC_RESPONSE_TYPE, value: new HapticResponse(false) };
    }
  }
}
`;

const MEDIA_PLUGIN_ETS = `import {
  AsyncPluginBase,
  BridgeCallContext,
  BridgeContextRequirement,
  BridgePluginContext,
  BridgePluginHookContext,
  BridgeTypedValue,
} from '@ohos-rs/ability';
import Want from '@ohos.app.ability.Want';
import common from '@ohos.app.ability.common';
import { ApplicationStateChangeCallback, wantAgent, WantAgent } from '@kit.AbilityKit';
import { avSession } from '@kit.AVSessionKit';
import { webview } from '@kit.ArkWeb';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
import { hibernateAllOhosBrowserFetch } from './BrowserFetchSheet';

const MEDIA_SYNC_REQUEST_TYPE = 'hghubx.media.SyncRequest';
const MEDIA_CLEAR_REQUEST_TYPE = 'hghubx.media.ClearRequest';
const MEDIA_ACTION_EVENT_TYPE = 'hghubx.media.ActionEvent';
const MEDIA_ACK_TYPE = 'hghubx.media.AckResponse';
const MAX_ARTWORK_BASE64_CHARS = 180000;
const BG_PAUSE_GRACE_MS = 4000;
const PAUSE_DEACTIVATE_GRACE_MS = 10000;

interface MediaSyncRequest {
  title: string;
  artist: string;
  album: string;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  playbackRate: number;
  canPrev: boolean;
  canNext: boolean;
  backgroundPlay: boolean;
  artworkKey: string;
  artworkBase64?: string;
}

class MediaAckResponse {
  readonly ok: boolean;

  constructor(ok: boolean) {
    this.ok = ok;
  }
}

class MediaActionEvent {
  readonly action: string;
  readonly positionMs?: number;
  readonly deltaMs?: number;

  constructor(action: string, positionMs?: number, deltaMs?: number) {
    this.action = action;
    if (positionMs !== undefined) {
      this.positionMs = positionMs;
    }
    if (deltaMs !== undefined) {
      this.deltaMs = deltaMs;
    }
  }
}

function clampNonNegMs(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function clampPlaybackRate(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 1.0;
  }
  return Math.max(0.0625, Math.min(16.0, value));
}

export class MediaBridgePlugin extends AsyncPluginBase {
  readonly id: string = 'hghubx.media';
  readonly requires: BridgeContextRequirement[] = ['ability'];

  private session: avSession.AVSession | null = null;
  private sessionActivated: boolean = false;
  private prevBound: boolean = false;
  private nextBound: boolean = false;
  private seekBound: boolean = false;
  private bgRunning: boolean = false;
  private bgStarting: boolean = false;
  private bgStopTimer: number | undefined = undefined;
  private sessionDeactivateTimer: number | undefined = undefined;
  private pauseDeactivateGen: number = 0;
  private inBackground: boolean = false;
  private timersPaused: boolean = false;
  private appStateCallback: ApplicationStateChangeCallback | null = null;
  private registeredAppContext: common.ApplicationContext | null = null;
  private lastAbilityContext: common.UIAbilityContext | null = null;
  private lastBackgroundPlay: boolean = false;
  private lastPlaying: boolean = false;
  private assetSeq: number = 0;
  private lastMetaDigest: string = '';
  private cachedArtworkKey: string = '';
  private cachedPixelMap: image.PixelMap | null = null;
  private pendingArtworkKey: string = '';
  private pendingArtworkBase64: string | undefined = undefined;
  private opToken: number = 0;
  private disposed: boolean = false;
  private queue: Promise<void> = Promise.resolve();

  private readonly handlePlay: () => void = (): void => {
    this.resumeWebTimersIfNeeded();
    this.emitAction('play');
  };

  private readonly handlePause: () => void = (): void => {
    this.emitAction('pause');
  };

  private readonly handleStop: () => void = (): void => {
    this.emitAction('stop');
  };

  private readonly handleNext: () => void = (): void => {
    this.emitAction('next');
  };

  private readonly handlePrev: () => void = (): void => {
    this.emitAction('prev');
  };

  private readonly handleSeek: (time: number) => void = (time: number): void => {
    if (typeof time === 'number' && Number.isFinite(time) && time >= 0) {
      this.emitAction('seekTo', Math.round(time));
    }
  };

  private emitAction(action: string, positionMs?: number, deltaMs?: number): void {
    if (this.disposed) {
      return;
    }
    try {
      const pluginContext: BridgePluginContext = this.getContext();
      if (!pluginContext.isActive()) {
        return;
      }
      const event = new MediaActionEvent(action, positionMs, deltaMs);
      pluginContext.invokeNativeSync(
        'media-action',
        MEDIA_ACTION_EVENT_TYPE,
        MEDIA_ACK_TYPE,
        event as ESObject,
      );
    } catch (_err) {
      // Ignore callbacks delivered while the bridge session is inactive or closing.
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next: Promise<void> = this.queue.then(
      async (): Promise<void> => {
        await task();
      },
      async (): Promise<void> => {
        await task();
      },
    );
    this.queue = next.catch((): void => {
      // Keep serial queue alive after any unexpected failure.
    });
    return next;
  }

  private clearBgStopTimer(): void {
    if (this.bgStopTimer !== undefined) {
      clearTimeout(this.bgStopTimer);
      this.bgStopTimer = undefined;
    }
  }

  private clearSessionDeactivateTimer(): void {
    this.pauseDeactivateGen += 1;
    if (this.sessionDeactivateTimer !== undefined) {
      clearTimeout(this.sessionDeactivateTimer);
      this.sessionDeactivateTimer = undefined;
    }
  }

  private pauseWebTimersIfNeeded(): void {
    if (this.timersPaused || this.disposed) {
      return;
    }
    if (this.lastBackgroundPlay && this.lastPlaying) {
      return;
    }
    try {
      webview.WebviewController.pauseAllTimers();
      this.timersPaused = true;
    } catch (_err) {
      // Best-effort pause on runtimes where WebviewController timer control is unavailable.
    }
  }

  private resumeWebTimersIfNeeded(): void {
    if (!this.timersPaused) {
      return;
    }
    this.timersPaused = false;
    try {
      webview.WebviewController.resumeAllTimers();
    } catch (_err) {
      // Ignore timer resume errors during teardown or restricted runtimes.
    }
  }

  private shouldHoldBackgroundTask(): boolean {
    return (
      !this.disposed &&
      this.lastBackgroundPlay &&
      this.lastPlaying &&
      (this.inBackground || this.appStateCallback === null)
    );
  }

  private ensureAppStateListener(abilityContext: common.UIAbilityContext): void {
    this.lastAbilityContext = abilityContext;
    if (this.appStateCallback !== null) {
      return;
    }
    try {
      const appCtx: common.ApplicationContext = abilityContext.getApplicationContext();
      const cb: ApplicationStateChangeCallback = {
        onApplicationForeground: (): void => {
          this.inBackground = false;
          this.resumeWebTimersIfNeeded();
          this.clearBgStopTimer();
          const ctx: common.UIAbilityContext | null = this.lastAbilityContext;
          if (!this.disposed && (this.bgRunning || this.bgStarting) && ctx !== null) {
            void this.enqueue(async (): Promise<void> => {
              if (!this.disposed && !this.inBackground) {
                await this.stopBackgroundTask(ctx);
              }
            });
          }
        },
        onApplicationBackground: (): void => {
          this.inBackground = true;
          hibernateAllOhosBrowserFetch();
          const ctx: common.UIAbilityContext | null = this.lastAbilityContext;
          if (!this.disposed && this.lastBackgroundPlay && this.lastPlaying && ctx !== null) {
            this.resumeWebTimersIfNeeded();
            void this.enqueue(async (): Promise<void> => {
              if (!this.disposed && this.inBackground && this.lastBackgroundPlay && this.lastPlaying) {
                await this.startBackgroundTask(ctx);
              }
            });
          } else if (!this.disposed) {
            this.pauseWebTimersIfNeeded();
          }
        },
      };
      appCtx.on('applicationStateChange', cb);
      this.appStateCallback = cb;
      this.registeredAppContext = appCtx;
    } catch (_err) {
      // Restricted runtime without applicationStateChange; fall back to direct sync gating.
      this.appStateCallback = null;
      this.registeredAppContext = null;
    }
  }

  private unregisterAppStateListener(): void {
    const appCtx: common.ApplicationContext | null = this.registeredAppContext;
    const cb: ApplicationStateChangeCallback | null = this.appStateCallback;
    this.registeredAppContext = null;
    this.appStateCallback = null;
    if (appCtx !== null && cb !== null) {
      try {
        appCtx.off('applicationStateChange', cb);
      } catch (_err) {
        // Ignore unregistration failures during teardown.
      }
    }
  }

  private async buildLaunchWantAgent(
    abilityContext: common.UIAbilityContext,
  ): Promise<WantAgent | null> {
    try {
      const bundleName: string = abilityContext.abilityInfo.bundleName;
      const abilityName: string = abilityContext.abilityInfo.name;
      if (bundleName.length === 0 || abilityName.length === 0) {
        return null;
      }
      const launchWant: Want = {
        bundleName: bundleName,
        abilityName: abilityName,
      };
      const info: wantAgent.WantAgentInfo = {
        wants: [launchWant],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
      };
      const agent: WantAgent = await wantAgent.getWantAgent(info);
      return agent;
    } catch (_err) {
      return null;
    }
  }

  private async ensureSession(
    abilityContext: common.UIAbilityContext,
  ): Promise<avSession.AVSession | null> {
    if (this.session !== null) {
      return this.session;
    }
    try {
      const created: avSession.AVSession = await avSession.createAVSession(
        abilityContext,
        'hghubx_media',
        'video',
      );
      this.session = created;
      this.sessionActivated = false;
      this.prevBound = false;
      this.nextBound = false;
      this.seekBound = false;
      this.lastMetaDigest = '';
      try {
        const agent: WantAgent | null = await this.buildLaunchWantAgent(abilityContext);
        if (agent !== null && this.session === created) {
          await created.setLaunchAbility(agent);
        }
      } catch (_launchErr) {
        // Best-effort launch ability binding.
      }
      try {
        created.on('play', this.handlePlay);
        created.on('pause', this.handlePause);
        created.on('stop', this.handleStop);
      } catch (_bindErr) {
        // Ignore unsupported session command listeners on restricted runtimes.
      }
      return created;
    } catch (_err) {
      return null;
    }
  }

  private syncCommandHandlers(
    session: avSession.AVSession,
    canPrev: boolean,
    canNext: boolean,
    canSeek: boolean,
  ): void {
    try {
      if (canPrev && !this.prevBound) {
        session.on('playPrevious', this.handlePrev);
        this.prevBound = true;
      } else if (!canPrev && this.prevBound) {
        session.off('playPrevious');
        this.prevBound = false;
      }
    } catch (_prevErr) {
      // Best-effort previous command toggle.
    }
    try {
      if (canNext && !this.nextBound) {
        session.on('playNext', this.handleNext);
        this.nextBound = true;
      } else if (!canNext && this.nextBound) {
        session.off('playNext');
        this.nextBound = false;
      }
    } catch (_nextErr) {
      // Best-effort next command toggle.
    }
    try {
      if (canSeek && !this.seekBound) {
        session.on('seek', this.handleSeek);
        this.seekBound = true;
      } else if (!canSeek && this.seekBound) {
        session.off('seek');
        this.seekBound = false;
      }
    } catch (_seekErr) {
      // Best-effort seek command toggle.
    }
  }

  private async decodeArtwork(base64: string): Promise<image.PixelMap | null> {
    if (base64.length === 0 || base64.length > MAX_ARTWORK_BASE64_CHARS) {
      return null;
    }
    let imageSource: image.ImageSource | null = null;
    try {
      const helper = new util.Base64Helper();
      const bytes: Uint8Array = await helper.decode(base64);
      if (bytes.byteLength === 0) {
        return null;
      }
      const buf: ArrayBuffer = (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength)
        ? (bytes.buffer as ArrayBuffer)
        : (bytes.slice().buffer as ArrayBuffer);
      imageSource = image.createImageSource(buf);
      const opts: image.DecodingOptions = {
        editable: false,
      };
      const pixelMap: image.PixelMap = await imageSource.createPixelMap(opts);
      return pixelMap;
    } catch (_err) {
      return null;
    } finally {
      if (imageSource !== null) {
        try {
          await imageSource.release();
        } catch (_relErr) {
          // Ignore ImageSource release failure.
        }
      }
    }
  }

  private async releasePixelMap(pm: image.PixelMap | null): Promise<void> {
    if (pm === null) {
      return;
    }
    try {
      await pm.release();
    } catch (_err) {
      // Ignore PixelMap release failure.
    }
  }

  private async startBackgroundTask(abilityContext: common.UIAbilityContext): Promise<void> {
    this.clearBgStopTimer();
    if (this.bgRunning || !this.shouldHoldBackgroundTask()) {
      return;
    }
    this.bgStarting = true;
    try {
      const agent: WantAgent | null = await this.buildLaunchWantAgent(abilityContext);
      if (agent === null || !this.shouldHoldBackgroundTask()) {
        return;
      }
      await backgroundTaskManager.startBackgroundRunning(
        abilityContext,
        backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
        agent,
      );
      this.bgRunning = true;
      if (!this.shouldHoldBackgroundTask()) {
        await this.stopBackgroundTask(abilityContext);
      }
    } catch (_err) {
      // HarmonyOS 2in1/PC or restricted environments may reject continuous tasks.
    } finally {
      this.bgStarting = false;
    }
  }

  private async stopBackgroundTask(abilityContext: common.UIAbilityContext): Promise<void> {
    this.clearBgStopTimer();
    if (!this.bgRunning) {
      return;
    }
    this.bgRunning = false;
    try {
      await backgroundTaskManager.stopBackgroundRunning(abilityContext);
    } catch (_err) {
      // Ignore if continuous task was already stopped by the system.
    }
  }

  private scheduleBackgroundStop(abilityContext: common.UIAbilityContext): void {
    if (this.bgStopTimer !== undefined || !this.bgRunning) {
      return;
    }
    this.bgStopTimer = setTimeout((): void => {
      this.bgStopTimer = undefined;
      if (this.disposed || (this.lastBackgroundPlay && this.lastPlaying)) {
        return;
      }
      void this.enqueue(async (): Promise<void> => {
        if (this.disposed || (this.lastBackgroundPlay && this.lastPlaying)) {
          return;
        }
        await this.stopBackgroundTask(abilityContext);
        if (this.inBackground && !this.disposed) {
          this.pauseWebTimersIfNeeded();
        }
      });
    }, BG_PAUSE_GRACE_MS);
  }

  private async deactivateSession(): Promise<void> {
    this.clearSessionDeactivateTimer();
    const active: avSession.AVSession | null = this.session;
    if (active === null || !this.sessionActivated) {
      return;
    }
    this.sessionActivated = false;
    try {
      await active.deactivate();
    } catch (_err) {
      // Ignore deactivation errors if the system already deactivated the session.
    }
  }

  private scheduleSessionDeactivate(): void {
    if (this.sessionDeactivateTimer !== undefined || !this.sessionActivated || this.session === null) {
      return;
    }
    const gen: number = this.pauseDeactivateGen;
    this.sessionDeactivateTimer = setTimeout((): void => {
      this.sessionDeactivateTimer = undefined;
      if (this.disposed || this.lastPlaying || gen !== this.pauseDeactivateGen) {
        return;
      }
      void this.enqueue(async (): Promise<void> => {
        if (this.disposed || this.lastPlaying || gen !== this.pauseDeactivateGen) {
          return;
        }
        await this.deactivateSession();
      });
    }, PAUSE_DEACTIVATE_GRACE_MS);
  }

  private async destroySession(): Promise<void> {
    this.clearSessionDeactivateTimer();
    const active: avSession.AVSession | null = this.session;
    this.session = null;
    const wasActivated: boolean = this.sessionActivated;
    this.sessionActivated = false;
    this.prevBound = false;
    this.nextBound = false;
    this.seekBound = false;
    this.lastMetaDigest = '';
    if (active === null) {
      return;
    }
    try {
      active.off('play');
    } catch (_err) {}
    try {
      active.off('pause');
    } catch (_err) {}
    try {
      active.off('stop');
    } catch (_err) {}
    try {
      active.off('playNext');
    } catch (_err) {}
    try {
      active.off('playPrevious');
    } catch (_err) {}
    try {
      active.off('seek');
    } catch (_err) {}
    if (wasActivated) {
      try {
        await active.deactivate();
      } catch (_err) {}
    }
    try {
      await active.destroy();
    } catch (_err) {}
  }

  private async teardown(abilityContext: common.UIAbilityContext): Promise<void> {
    this.lastBackgroundPlay = false;
    this.lastPlaying = false;
    await this.stopBackgroundTask(abilityContext);
    await this.destroySession();
    const pm: image.PixelMap | null = this.cachedPixelMap;
    this.cachedPixelMap = null;
    this.cachedArtworkKey = '';
    await this.releasePixelMap(pm);
    if (this.inBackground && !this.disposed) {
      this.pauseWebTimersIfNeeded();
    }
  }

  private async applySync(
    req: MediaSyncRequest,
    token: number,
    abilityContext: common.UIAbilityContext,
  ): Promise<boolean> {
    if (this.disposed || token !== this.opToken) {
      return true;
    }
    this.ensureAppStateListener(abilityContext);
    const playing: boolean = req.playing === true;
    const backgroundPlay: boolean = req.backgroundPlay === true;
    if (!this.inBackground || (backgroundPlay && playing)) {
      this.resumeWebTimersIfNeeded();
    }
    // Do not eagerly create or activate AVSession before playback actually starts.
    if (this.session === null && !playing) {
      this.lastBackgroundPlay = backgroundPlay;
      this.lastPlaying = false;
      if (backgroundPlay && this.inBackground) {
        this.scheduleBackgroundStop(abilityContext);
      } else {
        await this.stopBackgroundTask(abilityContext);
        if (this.inBackground && !this.disposed) {
          this.pauseWebTimersIfNeeded();
        }
      }
      return true;
    }
    const session: avSession.AVSession | null = await this.ensureSession(abilityContext);
    if (session === null) {
      return false;
    }
    if (this.disposed || token !== this.opToken) {
      return true;
    }

    const artKey: string = typeof req.artworkKey === 'string' ? req.artworkKey : '';
    let previousPixelMap: image.PixelMap | null = null;
    let artworkChanged: boolean = false;

    if (artKey.length === 0) {
      if (this.cachedPixelMap !== null || this.cachedArtworkKey.length > 0) {
        previousPixelMap = this.cachedPixelMap;
        this.cachedPixelMap = null;
        this.cachedArtworkKey = '';
        artworkChanged = true;
      }
    } else if (artKey !== this.cachedArtworkKey) {
      const rawBase64: string | undefined =
        typeof req.artworkBase64 === 'string' && req.artworkBase64.length > 0
          ? req.artworkBase64
          : this.pendingArtworkKey === artKey
            ? this.pendingArtworkBase64
            : undefined;
      if (rawBase64 !== undefined && rawBase64.length > 0) {
        const decoded: image.PixelMap | null = await this.decodeArtwork(rawBase64);
        if (this.disposed || token !== this.opToken) {
          await this.releasePixelMap(decoded);
          return true;
        }
        if (this.pendingArtworkKey === artKey) {
          this.pendingArtworkBase64 = undefined;
        }
        previousPixelMap = this.cachedPixelMap;
        this.cachedPixelMap = decoded;
        this.cachedArtworkKey = decoded !== null ? artKey : '';
        artworkChanged = true;
      } else if (this.cachedPixelMap !== null || this.cachedArtworkKey.length > 0) {
        previousPixelMap = this.cachedPixelMap;
        this.cachedPixelMap = null;
        this.cachedArtworkKey = '';
        artworkChanged = true;
      }
    }

    const title: string =
      typeof req.title === 'string' && req.title.length > 0 ? req.title : 'HGhubX';
    const artist: string = typeof req.artist === 'string' ? req.artist : '';
    const album: string =
      typeof req.album === 'string' && req.album.length > 0 ? req.album : 'HGhubX';
    const durationMs: number = clampNonNegMs(req.durationMs);
    const metaDigest: string =
      String(title.length) + ':' + title + '|' +
      String(artist.length) + ':' + artist + '|' +
      String(album.length) + ':' + album + '|' +
      String(durationMs) + '|' + this.cachedArtworkKey;

    if (artworkChanged || metaDigest !== this.lastMetaDigest) {
      this.assetSeq += 1;
      const metadata: avSession.AVMetadata = {
        assetId: 'hg-' + String(this.assetSeq),
        title: title,
        artist: artist,
        album: album,
      };
      if (durationMs > 0) {
        metadata.duration = durationMs;
      }
      if (this.cachedPixelMap !== null) {
        metadata.mediaImage = this.cachedPixelMap;
      }
      try {
        await session.setAVMetadata(metadata);
        this.lastMetaDigest = metaDigest;
      } catch (_metaErr) {
        // Best-effort metadata update.
      }
    }

    await this.releasePixelMap(previousPixelMap);

    if (this.disposed || token !== this.opToken) {
      return true;
    }

    this.syncCommandHandlers(
      session,
      req.canPrev === true,
      req.canNext === true,
      durationMs > 0,
    );

    const rawPosMs: number = clampNonNegMs(req.positionMs);
    const clampedPosMs: number = durationMs > 0 ? Math.min(durationMs, rawPosMs) : rawPosMs;
    const position: avSession.PlaybackPosition = {
      elapsedTime: clampedPosMs,
      updateTime: Date.now(),
    };
    const playbackState: avSession.AVPlaybackState = {
      state: playing
        ? avSession.PlaybackState.PLAYBACK_STATE_PLAY
        : avSession.PlaybackState.PLAYBACK_STATE_PAUSE,
      position: position,
      speed: clampPlaybackRate(req.playbackRate),
    };
    try {
      await session.setAVPlaybackState(playbackState);
    } catch (_stateErr) {
      // Best-effort playback state update.
    }

    if (playing && !this.sessionActivated && !this.disposed && token === this.opToken) {
      try {
        await session.activate();
        this.sessionActivated = true;
      } catch (_actErr) {
        // Best-effort activation.
      }
    }

    this.lastBackgroundPlay = backgroundPlay;
    this.lastPlaying = playing;

    if (playing) {
      this.clearSessionDeactivateTimer();
    } else if (this.sessionActivated) {
      this.scheduleSessionDeactivate();
    }

    // Only hold a continuous AUDIO_PLAYBACK background task when background continuity
    // is actually needed (or when applicationStateChange listener is unavailable).
    const needsBackgroundTask: boolean =
      backgroundPlay && playing && (this.inBackground || this.appStateCallback === null);
    if (needsBackgroundTask) {
      this.resumeWebTimersIfNeeded();
      await this.startBackgroundTask(abilityContext);
    } else if (backgroundPlay && !playing && (this.inBackground || this.appStateCallback === null)) {
      this.scheduleBackgroundStop(abilityContext);
    } else {
      await this.stopBackgroundTask(abilityContext);
      if (this.inBackground && !this.disposed && !(backgroundPlay && playing)) {
        this.pauseWebTimersIfNeeded();
      }
    }

    return true;
  }

  onClosing(_context: BridgePluginHookContext): void {
    this.disposed = true;
    this.opToken += 1;
    this.resumeWebTimersIfNeeded();
    this.clearBgStopTimer();
    this.clearSessionDeactivateTimer();
    this.unregisterAppStateListener();
    this.pendingArtworkKey = '';
    this.pendingArtworkBase64 = undefined;
  }

  async onDispose(context: BridgePluginHookContext): Promise<void> {
    this.disposed = true;
    this.opToken += 1;
    this.resumeWebTimersIfNeeded();
    this.clearBgStopTimer();
    this.clearSessionDeactivateTimer();
    this.unregisterAppStateListener();
    this.pendingArtworkKey = '';
    this.pendingArtworkBase64 = undefined;
    await this.enqueue(async (): Promise<void> => {
      await this.teardown(context.abilityContext);
    });
  }

  async invokeAsync(
    action: string,
    payload: BridgeTypedValue,
    context: BridgeCallContext,
  ): Promise<BridgeTypedValue> {
    if (!context.isActive() || this.disposed) {
      return { typeName: MEDIA_ACK_TYPE, value: new MediaAckResponse(false) };
    }

    if (action === 'sync') {
      if (
        payload.typeName !== MEDIA_SYNC_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.media.sync requires bridge type \${MEDIA_SYNC_REQUEST_TYPE}\`);
      }
      const req = payload.value as MediaSyncRequest;
      if (req.playing === true) {
        this.clearSessionDeactivateTimer();
      }
      const artKey: string = typeof req.artworkKey === 'string' ? req.artworkKey : '';
      if (
        artKey.length > 0 &&
        typeof req.artworkBase64 === 'string' &&
        req.artworkBase64.length > 0
      ) {
        this.pendingArtworkKey = artKey;
        this.pendingArtworkBase64 = req.artworkBase64;
      } else if (artKey !== this.pendingArtworkKey) {
        this.pendingArtworkKey = '';
        this.pendingArtworkBase64 = undefined;
      }
      const token: number = ++this.opToken;
      let ok: boolean = true;
      await this.enqueue(async (): Promise<void> => {
        if (this.disposed || token !== this.opToken || !context.isActive()) {
          return;
        }
        ok = await this.applySync(req, token, context.abilityContext);
      });
      return { typeName: MEDIA_ACK_TYPE, value: new MediaAckResponse(ok) };
    }

    if (action === 'clear') {
      if (
        payload.typeName !== MEDIA_CLEAR_REQUEST_TYPE ||
        payload.value === null ||
        typeof payload.value !== 'object'
      ) {
        throw new Error(\`hghubx.media.clear requires bridge type \${MEDIA_CLEAR_REQUEST_TYPE}\`);
      }
      this.opToken += 1;
      this.clearBgStopTimer();
      this.clearSessionDeactivateTimer();
      this.pendingArtworkKey = '';
      this.pendingArtworkBase64 = undefined;
      await this.enqueue(async (): Promise<void> => {
        await this.teardown(context.abilityContext);
      });
      return { typeName: MEDIA_ACK_TYPE, value: new MediaAckResponse(true) };
    }

    throw new Error(\`Unsupported hghubx.media action '\${action}'\`);
  }
}
`;

const BRIDGE_PLUGINS = [
  {
    className: "ShareBridgePlugin",
    fileName: "ShareBridgePlugin.ets",
    fileStem: "ShareBridgePlugin",
    source: SHARE_PLUGIN_ETS,
  },
  {
    className: "WindowBridgePlugin",
    fileName: "WindowBridgePlugin.ets",
    fileStem: "WindowBridgePlugin",
    source: WINDOW_PLUGIN_ETS,
  },
  {
    className: "HapticBridgePlugin",
    fileName: "HapticBridgePlugin.ets",
    fileStem: "HapticBridgePlugin",
    source: HAPTIC_PLUGIN_ETS,
  },
  {
    className: "MediaBridgePlugin",
    fileName: "MediaBridgePlugin.ets",
    fileStem: "MediaBridgePlugin",
    source: MEDIA_PLUGIN_ETS,
  },
];

function registerPluginInEntryAbility(entryAbilityPath, className, fileStem) {
  let code = fs.readFileSync(entryAbilityPath, "utf8");
  let changed = false;
  if (!code.includes(`from './${fileStem}'`)) {
    const importAnchor = "import { UrlPlugin } from '@ohos-rs/ability-plugin-url';";
    if (!code.includes(importAnchor)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 UrlPlugin 导入行`);
    }
    code = code.replace(
      importAnchor,
      `${importAnchor}\nimport { ${className} } from './${fileStem}';`,
    );
    changed = true;
  }
  if (!code.includes(`new ${className}()`)) {
    const pluginAnchor = "new LazyPlugin(() => new UrlPlugin()),";
    if (!code.includes(pluginAnchor)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 bridgePlugins 注册项`);
    }
    code = code.replace(
      pluginAnchor,
      `${pluginAnchor}\n    new LazyPlugin(() => new ${className}()),`,
    );
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(entryAbilityPath, code);
  }
}

function patchEntryAbilityTheme(entryAbilityPath) {
  let code = fs.readFileSync(entryAbilityPath, "utf8");
  let changed = false;

  if (!code.includes("ConfigurationConstant")) {
    const abilityKitImport = "import { AbilityConstant } from '@kit.AbilityKit';";
    if (!code.includes(abilityKitImport)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 AbilityConstant 导入行`);
    }
    code = code.replace(
      abilityKitImport,
      "import { AbilityConstant, ConfigurationConstant } from '@kit.AbilityKit';",
    );
    changed = true;
  }

  if (!code.includes("COLOR_MODE_NOT_SET")) {
    const onCreateSuper = "    super.onCreate(want, launchParam);";
    if (!code.includes(onCreateSuper)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 super.onCreate 调用行`);
    }
    code = code.replace(
      onCreateSuper,
      `    try {
      this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
    } catch (e) {
      console.warn('[Tauri] Failed to set follow-system colorMode: ' + JSON.stringify(e));
    }
${onCreateSuper}`,
    );
    changed = true;
  }

  const launchBarRe =
    /(setWindowSystemBarProperties\(\{\s*statusBarColor:\s*'#00000000',\s*statusBarContentColor:\s*')#FF000000(',\s*navigationBarColor:\s*'#00000000',\s*navigationBarContentColor:\s*')#FF000000(')/;
  if (launchBarRe.test(code)) {
    code = code.replace(launchBarRe, "$1#FFFFFFFF$2#FFFFFFFF$3");
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(entryAbilityPath, code);
  }
  return changed;
}

function findTsBlockEnd(code, openIndex) {
  let depth = 0;
  let i = openIndex;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findMethodRange(code, methodName) {
  const re = new RegExp(
    `(?:^|\\n)([ \\t]*)(?:(?:public|protected|private)\\s+)?(?:override\\s+)?(?:async\\s+)?${escapeRegExp(methodName)}\\s*\\(([^)]*)\\)(?:\\s*:\\s*[^\\n{]+)?\\s*\\{`,
  );
  const match = re.exec(code);
  if (!match) return null;
  const openBrace = match.index + match[0].length - 1;
  const closeBrace = findTsBlockEnd(code, openBrace);
  if (closeBrace < 0) {
    throw new Error(`[patch-ohos-project] ${methodName} 方法体括号不匹配`);
  }
  const firstParam = match[2].split(",")[0]?.trim().split(/[:?=\s]/)[0] || "want";
  return {
    indent: match[1] || "  ",
    wantParam: firstParam,
    openBrace,
    closeBrace,
    body: code.slice(openBrace + 1, closeBrace),
  };
}

function patchEntryAbilityDeepLink(entryAbilityPath) {
  let code = fs.readFileSync(entryAbilityPath, "utf8");
  let changed = false;

  const hasDeepLinkImport =
    /import\s*\{[^}]*\bdispatchOhosDeepLink\b[^}]*\}\s*from\s*['"]\.\/WindowBridgePlugin['"]/.test(
      code,
    );
  if (!hasDeepLinkImport) {
    const existingWinImport =
      /import\s*\{([^}]*)\}\s*from\s*(['"])\.\/WindowBridgePlugin\2\s*;?/.exec(code);
    if (existingWinImport) {
      const names = existingWinImport[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      names.push("dispatchOhosDeepLink");
      code = code.replace(
        existingWinImport[0],
        `import { ${names.join(", ")} } from './WindowBridgePlugin';`,
      );
      changed = true;
    } else {
      const importAnchor = "import { UrlPlugin } from '@ohos-rs/ability-plugin-url';";
      if (!code.includes(importAnchor)) {
        throw new Error(
          `[patch-ohos-project] ${entryAbilityPath} 缺少预期的 WindowBridgePlugin/UrlPlugin 导入行`,
        );
      }
      code = code.replace(
        importAnchor,
        `${importAnchor}\nimport { dispatchOhosDeepLink } from './WindowBridgePlugin';`,
      );
      changed = true;
    }
  }

  if (!/^\s*import\b[^;\n]*\bWant\b/m.test(code)) {
    const importAnchor = "import { UrlPlugin } from '@ohos-rs/ability-plugin-url';";
    if (!code.includes(importAnchor)) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 UrlPlugin 导入行`);
    }
    code = code.replace(importAnchor, `${importAnchor}\nimport Want from '@ohos.app.ability.Want';`);
    changed = true;
  }

  if (!/^\s*import\b[^;\n]*\bAbilityConstant\b/m.test(code)) {
    const existingAbilityKit =
      /import\s*\{([^}]*)\}\s*from\s*(['"])@kit\.AbilityKit\2\s*;?/.exec(code);
    if (existingAbilityKit) {
      const names = existingAbilityKit[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      names.unshift("AbilityConstant");
      code = code.replace(
        existingAbilityKit[0],
        `import { ${names.join(", ")} } from '@kit.AbilityKit';`,
      );
      changed = true;
    } else {
      const importAnchor = "import { UrlPlugin } from '@ohos-rs/ability-plugin-url';";
      if (!code.includes(importAnchor)) {
        throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 UrlPlugin 导入行`);
      }
      code = code.replace(
        importAnchor,
        `${importAnchor}\nimport { AbilityConstant } from '@kit.AbilityKit';`,
      );
      changed = true;
    }
  }

  const onCreateRange = findMethodRange(code, "onCreate");
  if (!onCreateRange) {
    throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 onCreate 方法定义`);
  }
  if (!onCreateRange.body.includes("dispatchOhosDeepLink(")) {
    const superCall = /([ \t]*)super\.onCreate\([^;]*\);/.exec(onCreateRange.body);
    if (!superCall) {
      throw new Error(`[patch-ohos-project] ${entryAbilityPath} 缺少预期的 super.onCreate 调用行`);
    }
    const insertAt = onCreateRange.openBrace + 1 + superCall.index + superCall[0].length;
    const bodyIndent = superCall[1] || `${onCreateRange.indent}  `;
    code =
      code.slice(0, insertAt) +
      `\n${bodyIndent}dispatchOhosDeepLink(${onCreateRange.wantParam}?.uri);` +
      code.slice(insertAt);
    changed = true;
  }

  const onNewWantRange = findMethodRange(code, "onNewWant");
  if (onNewWantRange) {
    if (!onNewWantRange.body.includes("dispatchOhosDeepLink(")) {
      const superCall = /([ \t]*)super\.onNewWant\([^;]*\);/.exec(onNewWantRange.body);
      if (superCall) {
        const insertAt = onNewWantRange.openBrace + 1 + superCall.index + superCall[0].length;
        const bodyIndent = superCall[1] || `${onNewWantRange.indent}  `;
        code =
          code.slice(0, insertAt) +
          `\n${bodyIndent}dispatchOhosDeepLink(${onNewWantRange.wantParam}?.uri);` +
          code.slice(insertAt);
      } else {
        const insertAt = onNewWantRange.openBrace + 1;
        const bodyIndent = `${onNewWantRange.indent}  `;
        code =
          code.slice(0, insertAt) +
          `\n${bodyIndent}dispatchOhosDeepLink(${onNewWantRange.wantParam}?.uri);` +
          code.slice(insertAt);
      }
      changed = true;
    }
  } else {
    const updatedOnCreate = findMethodRange(code, "onCreate");
    const indent = updatedOnCreate.indent;
    const bodyIndent = `${indent}  `;
    const methodBlock =
      `\n\n${indent}onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {\n` +
      `${bodyIndent}super.onNewWant(want, launchParam);\n` +
      `${bodyIndent}dispatchOhosDeepLink(want?.uri);\n` +
      `${indent}}`;
    const insertAt = updatedOnCreate.closeBrace + 1;
    code = code.slice(0, insertAt) + methodBlock + code.slice(insertAt);
    changed = true;
  }

  if (changed) {
    fs.writeFileSync(entryAbilityPath, code);
  }
  return changed;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findJson5BlockEnd(raw, openIndex, openChar, closeChar) {
  let depth = 0;
  let i = openIndex;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < raw.length) {
        if (raw[i] === "\\") {
          i += 2;
          continue;
        }
        if (raw[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function skipJson5Trivia(raw, startIndex) {
  let i = startIndex;
  while (i < raw.length) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function findLastJson5TokenBefore(raw, openIndex, closeIndex) {
  let i = openIndex + 1;
  let lastChar = "";
  let lastEnd = -1;
  while (i < closeIndex) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < closeIndex) {
        if (raw[i] === "\\") {
          i += 2;
          continue;
        }
        if (raw[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      lastChar = quote;
      lastEnd = i;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < closeIndex && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < closeIndex && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    lastChar = ch;
    lastEnd = i + 1;
    i += 1;
  }
  return { lastChar, lastEnd };
}

function ensurePermission(moduleJson5Path, permissionName) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  const existingRe = new RegExp(`["']${escapeRegExp(permissionName)}["']`);
  if (existingRe.test(raw)) return false;
  const match = /(?:["']requestPermissions["']|\brequestPermissions)\s*:\s*\[/.exec(raw);
  if (match) {
    const insertAt = match.index + match[0].length;
    const after = raw.slice(insertAt);
    const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
    const trailingComma = trimmedAfter.startsWith("]") ? "" : ",";
    const entry = `\n      {\n        "name": "${permissionName}"\n      }${trailingComma}`;
    fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + entry + after);
    return true;
  }
  const moduleMatch = /"module"\s*:\s*\{/.exec(raw);
  if (!moduleMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 module 对象`);
  }
  const insertAt = moduleMatch.index + moduleMatch[0].length;
  const block = `\n    "requestPermissions": [\n      {\n        "name": "${permissionName}"\n      }\n    ],`;
  fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + block + raw.slice(insertAt));
  return true;
}

function ensureAbilityBackgroundMode(moduleJson5Path, abilityName, mode) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  const abilitiesMatch = /(?:["']abilities["']|\babilities)\s*:\s*\[/.exec(raw);
  if (!abilitiesMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 abilities 数组`);
  }
  const arrayOpen = abilitiesMatch.index + abilitiesMatch[0].length - 1;
  const arrayClose = findJson5BlockEnd(raw, arrayOpen, "[", "]");
  if (arrayClose < 0) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 abilities 数组括号不匹配`);
  }

  const nameRe = new RegExp(`(?:["']name["']|\\bname)\\s*:\\s*["']${escapeRegExp(abilityName)}["']`);
  const modeRe = new RegExp(`["']${escapeRegExp(mode)}["']`);

  let cursor = arrayOpen + 1;
  while (cursor < arrayClose) {
    cursor = skipJson5Trivia(raw, cursor);
    if (cursor >= arrayClose) break;
    if (raw[cursor] === ",") {
      cursor += 1;
      continue;
    }
    if (raw[cursor] !== "{") {
      cursor += 1;
      continue;
    }
    const objEnd = findJson5BlockEnd(raw, cursor, "{", "}");
    if (objEnd < 0 || objEnd > arrayClose) {
      throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 ability 对象括号不匹配`);
    }
    const objSlice = raw.slice(cursor, objEnd + 1);
    if (nameRe.test(objSlice)) {
      const bgMatch = /(?:["']backgroundModes["']|\bbackgroundModes)\s*:\s*\[/.exec(objSlice);
      if (bgMatch) {
        const bgOpen = cursor + bgMatch.index + bgMatch[0].length - 1;
        const bgClose = findJson5BlockEnd(raw, bgOpen, "[", "]");
        if (bgClose < 0 || bgClose > objEnd) {
          throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 backgroundModes 数组括号不匹配`);
        }
        const bgSlice = raw.slice(bgOpen, bgClose + 1);
        if (modeRe.test(bgSlice)) {
          return false;
        }
        const insertAt = bgOpen + 1;
        const after = raw.slice(insertAt);
        const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
        const trailingComma = trimmedAfter.startsWith("]") ? "" : ",";
        const entry = `\n          "${mode}"${trailingComma}`;
        fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + entry + after);
        return true;
      }
      const insertAt = cursor + 1;
      const after = raw.slice(insertAt);
      const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
      const trailingComma = trimmedAfter.startsWith("}") ? "" : ",";
      const block = `\n        "backgroundModes": [\n          "${mode}"\n        ]${trailingComma}`;
      fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + block + after);
      return true;
    }
    cursor = objEnd + 1;
  }

  throw new Error(`[patch-ohos-project] ${moduleJson5Path} 中未找到 ${abilityName} 定义`);
}

function ensureAbilityDeepLinkSkill(moduleJson5Path, abilityName, scheme, host) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  const abilitiesMatch = /(?:["']abilities["']|\babilities)\s*:\s*\[/.exec(raw);
  if (!abilitiesMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 abilities 数组`);
  }
  const arrayOpen = abilitiesMatch.index + abilitiesMatch[0].length - 1;
  const arrayClose = findJson5BlockEnd(raw, arrayOpen, "[", "]");
  if (arrayClose < 0) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 abilities 数组括号不匹配`);
  }

  const nameRe = new RegExp(`(?:["']name["']|\\bname)\\s*:\\s*["']${escapeRegExp(abilityName)}["']`);
  const schemeRe = new RegExp(`(?:["']scheme["']|\\bscheme)\\s*:\\s*["']${escapeRegExp(scheme)}["']`);
  const uriLines = host
    ? `                "scheme": ${JSON.stringify(scheme)},\n                "host": ${JSON.stringify(host)}`
    : `                "scheme": ${JSON.stringify(scheme)}`;
  const skillBlock = [
    "          {",
    '            "entities": [',
    '              "entity.system.browsable"',
    "            ],",
    '            "actions": [',
    '              "ohos.want.action.viewData"',
    "            ],",
    '            "uris": [',
    "              {",
    uriLines,
    "              }",
    "            ]",
    "          }",
  ].join("\n");

  let cursor = arrayOpen + 1;
  while (cursor < arrayClose) {
    cursor = skipJson5Trivia(raw, cursor);
    if (cursor >= arrayClose) break;
    if (raw[cursor] === ",") {
      cursor += 1;
      continue;
    }
    if (raw[cursor] !== "{") {
      cursor += 1;
      continue;
    }
    const objEnd = findJson5BlockEnd(raw, cursor, "{", "}");
    if (objEnd < 0 || objEnd > arrayClose) {
      throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 ability 对象括号不匹配`);
    }
    const objSlice = raw.slice(cursor, objEnd + 1);
    if (nameRe.test(objSlice)) {
      const skillsMatch = /(?:["']skills["']|\bskills)\s*:\s*\[/.exec(objSlice);
      if (skillsMatch) {
        const skillsOpen = cursor + skillsMatch.index + skillsMatch[0].length - 1;
        const skillsClose = findJson5BlockEnd(raw, skillsOpen, "[", "]");
        if (skillsClose < 0 || skillsClose > objEnd) {
          throw new Error(`[patch-ohos-project] ${moduleJson5Path} 的 skills 数组括号不匹配`);
        }
        const skillsSlice = raw.slice(skillsOpen, skillsClose + 1);
        if (schemeRe.test(skillsSlice)) {
          return false;
        }
        const { lastChar, lastEnd } = findLastJson5TokenBefore(raw, skillsOpen, skillsClose);
        if (lastEnd < 0) {
          const insertion = `\n${skillBlock}\n        `;
          fs.writeFileSync(
            moduleJson5Path,
            raw.slice(0, skillsOpen + 1) + insertion + raw.slice(skillsClose),
          );
          return true;
        }
        const prefix = lastChar === "," ? "\n" : ",\n";
        fs.writeFileSync(
          moduleJson5Path,
          raw.slice(0, lastEnd) + prefix + skillBlock + raw.slice(lastEnd),
        );
        return true;
      }
      const insertAt = cursor + 1;
      const after = raw.slice(insertAt);
      const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
      const trailingComma = trimmedAfter.startsWith("}") ? "" : ",";
      const block = `\n        "skills": [\n${skillBlock}\n        ]${trailingComma}`;
      fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + block + after);
      return true;
    }
    cursor = objEnd + 1;
  }

  throw new Error(`[patch-ohos-project] ${moduleJson5Path} 中未找到 ${abilityName} 定义`);
}

function ensureCompressNativeLibs(moduleJson5Path) {
  if (!fs.existsSync(moduleJson5Path)) return false;
  const raw = fs.readFileSync(moduleJson5Path, "utf8");
  const existing = /(^[ \t]*(?:["']compressNativeLibs["']|compressNativeLibs)\s*:\s*)(true|false)\b/m.exec(raw);
  if (existing) {
    if (existing[2] === "true") return false;
    const updated = raw.replace(existing[0], `${existing[1]}true`);
    fs.writeFileSync(moduleJson5Path, updated);
    return true;
  }
  const moduleMatch = /"module"\s*:\s*\{/.exec(raw);
  if (!moduleMatch) {
    throw new Error(`[patch-ohos-project] ${moduleJson5Path} 缺少预期的 module 对象`);
  }
  const insertAt = moduleMatch.index + moduleMatch[0].length;
  const after = raw.slice(insertAt);
  const trimmedAfter = after.replace(/^(?:\s|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)*/, "");
  const trailingComma = trimmedAfter.startsWith("}") ? "" : ",";
  const entry = `\n    "compressNativeLibs": true${trailingComma}`;
  fs.writeFileSync(moduleJson5Path, raw.slice(0, insertAt) + entry + after);
  return true;
}

let patchedCount = 0;
let themePatchCount = 0;
let deepLinkAbilityCount = 0;
let vibratePermCount = 0;
let bgPermCount = 0;
let bgModeCount = 0;
let deepLinkSkillCount = 0;
let compressCount = 0;
for (const entryDir of ["entry_mobile", "entry_desktop"]) {
  const mainDir = path.join(ohosRoot, entryDir, "src", "main");
  const abilityDir = path.join(mainDir, "ets", "entryability");
  const entryAbilityPath = path.join(abilityDir, "EntryAbility.ets");
  if (!fs.existsSync(entryAbilityPath)) continue;

  for (const plugin of BRIDGE_PLUGINS) {
    fs.writeFileSync(path.join(abilityDir, plugin.fileName), plugin.source);
    registerPluginInEntryAbility(entryAbilityPath, plugin.className, plugin.fileStem);
  }
  const legacySourceBrowserSheet = path.join(abilityDir, "SourceBrowserSheet.ets");
  if (fs.existsSync(legacySourceBrowserSheet)) {
    fs.unlinkSync(legacySourceBrowserSheet);
  }
  fs.writeFileSync(path.join(abilityDir, "BrowserFetchSheet.ets"), BROWSER_FETCH_SHEET_ETS);
  if (patchEntryAbilityTheme(entryAbilityPath)) {
    themePatchCount += 1;
  }
  if (patchEntryAbilityDeepLink(entryAbilityPath)) {
    deepLinkAbilityCount += 1;
  }

  const moduleJson5Path = path.join(mainDir, "module.json5");
  if (ensurePermission(moduleJson5Path, "ohos.permission.VIBRATE")) {
    vibratePermCount += 1;
  }
  if (ensurePermission(moduleJson5Path, "ohos.permission.KEEP_BACKGROUND_RUNNING")) {
    bgPermCount += 1;
  }
  if (ensureAbilityBackgroundMode(moduleJson5Path, "EntryAbility", "audioPlayback")) {
    bgModeCount += 1;
  }
  if (ensureAbilityDeepLinkSkill(moduleJson5Path, "EntryAbility", "hghubx", "import")) {
    deepLinkSkillCount += 1;
  }
  if (ensureCompressNativeLibs(moduleJson5Path)) {
    compressCount += 1;
  }
  patchedCount += 1;
}

if (patchedCount === 0) {
  throw new Error("[patch-ohos-project] 未找到任何 EntryAbility.ets，无法注入鸿蒙桥接插件");
}
console.log(
  `[patch-ohos-project] 已向 ${patchedCount} 个 HarmonyOS entry 注入 ShareBridgePlugin / WindowBridgePlugin / HapticBridgePlugin / MediaBridgePlugin（系统主题初始化 ${themePatchCount} 处，深链入口补丁 ${deepLinkAbilityCount} 处，新增 VIBRATE 权限 ${vibratePermCount} 处，新增 KEEP_BACKGROUND_RUNNING 权限 ${bgPermCount} 处，新增 audioPlayback 后台模式 ${bgModeCount} 处，新增 hghubx 深链 skill ${deepLinkSkillCount} 处，开启 compressNativeLibs ${compressCount} 处）`,
);
