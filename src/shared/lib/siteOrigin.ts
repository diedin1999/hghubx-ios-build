/** 当前激活视频源的协议与域名（由线路/视频源同步注入，壳本体不硬编码任何站点域名） */
let activeSiteOrigin = "";

/** 读取当前生效线路的协议与域名 */
export function getSiteOrigin(): string {
  return activeSiteOrigin;
}

/** 同步当前生效线路的协议与域名，用于识别正文中的同源站内视频链接 */
export function setSiteOrigin(base: string): void {
  try {
    const u = new URL(base.trim());
    if (u.protocol === "http:" || u.protocol === "https:") {
      activeSiteOrigin = u.origin;
      return;
    }
  } catch { /* ignore invalid base */ }
  activeSiteOrigin = "";
}
