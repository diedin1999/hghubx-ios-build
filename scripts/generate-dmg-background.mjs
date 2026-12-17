#!/usr/bin/env node
/**
 * Render src-tauri/icons/dmg-background.svg to 1x (660x400 @ 72 DPI) and
 * 2x Retina (1320x800 @ 144 DPI) PNGs with explicit PNG pHYs chunks.
 * Pass `--preview <path>` to also emit a simulated macOS Finder window preview.
 */
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const iconsDir = join(root, "src-tauri", "icons");
const sourceSvgPath = join(iconsDir, "dmg-background.svg");
const out1xPath = join(iconsDir, "dmg-background.png");
const out2xPath = join(iconsDir, "dmg-background@2x.png");

const LOGICAL_WIDTH = 660;
const LOGICAL_HEIGHT = 400;
const APP_POS = { x: 176, y: 200 };
const APPS_POS = { x: 484, y: 200 };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function setPngDpi(pngBuffer, dpi) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!pngBuffer.subarray(0, 8).equals(sig)) throw new Error("Expected PNG data");
  const ppm = Math.round(dpi / 0.0254);
  const physData = Buffer.alloc(9);
  physData.writeUInt32BE(ppm, 0);
  physData.writeUInt32BE(ppm, 4);
  physData.writeUInt8(1, 8);
  const physChunk = makeChunk("pHYs", physData);

  const chunks = [sig];
  let offset = 8;
  let inserted = false;
  while (offset < pngBuffer.length) {
    const length = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.toString("ascii", offset + 4, offset + 8);
    const total = length + 12;
    const raw = pngBuffer.subarray(offset, offset + total);
    offset += total;
    if (type === "pHYs") continue;
    chunks.push(raw);
    if (type === "IHDR" && !inserted) {
      chunks.push(physChunk);
      inserted = true;
    }
  }
  return Buffer.concat(chunks);
}

async function resolveBrowser() {
  if (process.env.BROWSER_EXECUTABLE) return process.env.BROWSER_EXECUTABLE;
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

const previewArgIndex = process.argv.indexOf("--preview");
const previewPath = previewArgIndex >= 0 && process.argv[previewArgIndex + 1]
  ? resolve(process.argv[previewArgIndex + 1])
  : null;

const svgMarkup = await readFile(sourceSvgPath, "utf8");
const browser = await chromium.launch({ headless: true, executablePath: await resolveBrowser() });

try {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body { margin: 0; padding: 0; width: ${LOGICAL_WIDTH}px; height: ${LOGICAL_HEIGHT}px; overflow: hidden; background: transparent; }
    svg { display: block; width: ${LOGICAL_WIDTH}px; height: ${LOGICAL_HEIGHT}px; }
  </style></head><body>${svgMarkup}</body></html>`;

  for (const [scale, dpi, targetPath] of [
    [1, 72, out1xPath],
    [2, 144, out2xPath],
  ]) {
    const context = await browser.newContext({
      viewport: { width: LOGICAL_WIDTH, height: LOGICAL_HEIGHT },
      deviceScaleFactor: scale,
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load" });
    const raw = await page.screenshot({ type: "png" });
    await writeFile(targetPath, setPngDpi(raw, dpi));
    await context.close();
    console.log(`[dmg-bg] wrote ${targetPath} (${LOGICAL_WIDTH * scale}x${LOGICAL_HEIGHT * scale} @ ${dpi} DPI)`);
  }

  if (previewPath) {
    const appIconBase64 = (await readFile(join(iconsDir, "128x128@2x.png"))).toString("base64");
    const bg2xBase64 = (await readFile(out2xPath)).toString("base64");
    const previewHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body {
        margin: 0; padding: 24px; width: 708px; height: 476px; overflow: hidden;
        background: #1e242b;
        font-family: 'SF Pro Text', 'Noto Sans', -apple-system, BlinkMacSystemFont, sans-serif;
      }
      .win {
        width: 660px; height: 428px; border-radius: 12px; overflow: hidden;
        box-shadow: 0 22px 54px rgba(0,0,0,0.45), 0 0 0 0.5px rgba(255,255,255,0.22);
        background: #eef5f9;
      }
      .titlebar {
        height: 28px; background: linear-gradient(#eceeef, #dfe2e5);
        border-bottom: 1px solid rgba(0,0,0,0.12);
        display: flex; align-items: center; position: relative; padding: 0 12px;
      }
      .lights { display: flex; gap: 8px; }
      .dot { width: 12px; height: 12px; border-radius: 50%; }
      .r { background: #ff5f57; } .y { background: #febc2e; } .g { background: #28c840; }
      .title {
        position: absolute; left: 50%; transform: translateX(-50%);
        font-size: 13px; font-weight: 600; color: #333;
      }
      .canvas {
        position: relative; width: 660px; height: 400px;
        background: url("data:image/png;base64,${bg2xBase64}") center / 660px 400px no-repeat;
      }
      .item {
        position: absolute; transform: translate(-50%, -50%);
        width: 128px; height: 128px; display: flex; align-items: center; justify-content: center;
      }
      .item img { width: 112px; height: 112px; filter: drop-shadow(0 6px 12px rgba(0,0,0,0.22)); }
      .label {
        position: absolute; top: 132px; left: 50%; transform: translateX(-50%);
        font-size: 16px; font-weight: 500; color: #000000; white-space: nowrap;
      }
      .folder {
        width: 112px; height: 92px; border-radius: 14px; position: relative;
        background: linear-gradient(180deg, #6dc4ff 0%, #3aa3f7 100%);
        box-shadow: 0 6px 14px rgba(10, 90, 170, 0.25), inset 0 1px 0 rgba(255,255,255,0.45);
      }
      .folder::before {
        content: ""; position: absolute; top: -10px; left: 0; width: 44px; height: 14px;
        border-radius: 6px 8px 0 0; background: #5cb9fb;
      }
      .folder::after {
        content: "A"; position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
        font-size: 46px; font-weight: 600; color: rgba(15, 78, 148, 0.42);
      }
    </style></head><body>
      <div class="win">
        <div class="titlebar">
          <div class="lights"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span></div>
          <div class="title">HGhubX</div>
        </div>
        <div class="canvas">
          <div class="item" style="left:${APP_POS.x}px; top:${APP_POS.y}px;">
            <img src="data:image/png;base64,${appIconBase64}" alt="HGhubX"/>
            <div class="label">HGhubX</div>
          </div>
          <div class="item" style="left:${APPS_POS.x}px; top:${APPS_POS.y}px;">
            <div class="folder"></div>
            <div class="label">Applications</div>
          </div>
        </div>
      </div>
    </body></html>`;
    const ctx = await browser.newContext({ viewport: { width: 708, height: 476 }, deviceScaleFactor: 2 });
    const page = await ctx.newPage();
    await page.setContent(previewHtml, { waitUntil: "load" });
    await page.screenshot({ path: previewPath, type: "png" });
    await ctx.close();
    console.log(`[dmg-bg] wrote simulated Finder preview ${previewPath}`);
  }
} finally {
  await browser.close();
}
