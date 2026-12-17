#!/usr/bin/env node
/**
 * Generate 2x HiDPI 24-bit uncompressed Windows BMP artwork for the NSIS installer:
 * - src-tauri/nsis/sidebar.bmp (328x628, exact 2x of MUI2 164x314)
 * - src-tauri/nsis/header.bmp  (300x114, exact 2x of MUI2 150x57, seamless #FFFFFF ground)
 *
 * Uses headless Chromium (via playwright-core) for crisp SVG rendering and a pure-Node
 * PNG -> 24-bit BI_RGB BMP encoder so Win32 LoadImage/NSIS always loads them cleanly.
 */
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { chromium } from "playwright-core";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "src-tauri", "nsis");

const BRAND_ICON_MARK = `
  <g transform="translate(-2.909091 -2.909091) scale(1.4545455)">
    <path d="M14 13v22M14 24h10M24 13v22" stroke="#60cdff" stroke-width="4.4" stroke-linecap="round" fill="none"/>
    <path d="M31 17.5c3.2 0 5.5 2.6 5.5 6.5S34.2 30.5 31 30.5" stroke="#60cdff" stroke-width="4" stroke-linecap="round" fill="none"/>
  </g>
  <path d="M40 27.2 46.3 31.9 40 36.6Z" fill="#b1f5dc"/>
  <path d="M46.7 11.3 52.5 17.1M52.5 11.3 46.7 17.1" stroke="#b1f5dc" stroke-width="2.9" stroke-linecap="round"/>
`;

const SIDEBAR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="328" height="628" viewBox="0 0 328 628">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="328" y2="628" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#093f54"/>
      <stop offset="46%" stop-color="#042434"/>
      <stop offset="100%" stop-color="#06121a"/>
    </linearGradient>
    <radialGradient id="glow-main" cx="164" cy="236" r="175" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#60cdff" stop-opacity="0.28"/>
      <stop offset="52%" stop-color="#38bdf8" stop-opacity="0.08"/>
      <stop offset="100%" stop-color="#042434" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glow-mint" cx="268" cy="112" r="140" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#b1f5dc" stop-opacity="0.14"/>
      <stop offset="100%" stop-color="#042434" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="icon-bg" x1="4" y1="0" x2="60" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#06465b"/>
      <stop offset="100%" stop-color="#002837"/>
    </linearGradient>
    <linearGradient id="accent-grad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#60cdff"/>
      <stop offset="100%" stop-color="#b1f5dc"/>
    </linearGradient>
    <linearGradient id="x-grad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#60cdff"/>
      <stop offset="100%" stop-color="#b1f5dc"/>
    </linearGradient>
    <filter id="icon-shadow" x="-35%" y="-30%" width="170%" height="175%">
      <feDropShadow dx="0" dy="10" stdDeviation="14" flood-color="#01070b" flood-opacity="0.58"/>
    </filter>
  </defs>

  <rect width="328" height="628" fill="url(#bg)"/>
  <rect width="328" height="628" fill="url(#glow-main)"/>
  <rect width="328" height="628" fill="url(#glow-mint)"/>

  <!-- Subtle architectural rings framing the brand mark -->
  <circle cx="164" cy="238" r="108" fill="none" stroke="#60cdff" stroke-opacity="0.11" stroke-width="1.2"/>
  <circle cx="164" cy="238" r="154" fill="none" stroke="#b1f5dc" stroke-opacity="0.06" stroke-width="1"/>
  <path d="M-24 494 Q164 436 352 508" fill="none" stroke="#60cdff" stroke-opacity="0.09" stroke-width="1.2"/>
  <path d="M-24 522 Q164 468 352 536" fill="none" stroke="#b1f5dc" stroke-opacity="0.06" stroke-width="1"/>

  <!-- Centered HGhubX rounded-square emblem (124x124) -->
  <g filter="url(#icon-shadow)">
    <g transform="translate(102 176) scale(1.9375)">
      <rect width="64" height="64" rx="17.455" fill="url(#icon-bg)"/>
      <rect x="0.7" y="0.7" width="62.6" height="62.6" rx="16.75" fill="none" stroke="#60cdff" stroke-opacity="0.34" stroke-width="1"/>
      ${BRAND_ICON_MARK}
    </g>
  </g>

  <!-- Crisp geometric wordmark -->
  <text x="164" y="362" text-anchor="middle" font-family="'Segoe UI', 'Inter', 'DejaVu Sans', system-ui, sans-serif" font-size="34" font-weight="700" letter-spacing="0.4">
    <tspan fill="#f1f7fa">HGhub</tspan><tspan fill="url(#x-grad)">X</tspan>
  </text>

  <!-- Minimalist bottom luminous bar -->
  <rect x="138" y="574" width="52" height="3.5" rx="1.75" fill="url(#accent-grad)" opacity="0.65"/>

  <!-- Subtle right divider edge against white MUI2 content pane -->
  <rect x="326.5" y="0" width="1.5" height="628" fill="#0d2a38"/>
</svg>`;

const HEADER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="114" viewBox="0 0 300 114">
  <defs>
    <linearGradient id="icon-bg" x1="4" y1="0" x2="60" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#06465b"/>
      <stop offset="100%" stop-color="#002837"/>
    </linearGradient>
    <linearGradient id="x-grad-light" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0284c7"/>
      <stop offset="100%" stop-color="#0d9488"/>
    </linearGradient>
    <filter id="header-shadow" x="-30%" y="-25%" width="160%" height="165%">
      <feDropShadow dx="0" dy="4" stdDeviation="5" flood-color="#06465b" flood-opacity="0.22"/>
    </filter>
  </defs>

  <!-- Pure #FFFFFF background to blend seamlessly with MUI2 white header bar -->
  <rect width="300" height="114" fill="#ffffff"/>

  <!-- Right-aligned HGhubX icon (56x56) + wordmark -->
  <g filter="url(#header-shadow)">
    <g transform="translate(72 29) scale(0.875)">
      <rect width="64" height="64" rx="17.455" fill="url(#icon-bg)"/>
      <rect x="0.7" y="0.7" width="62.6" height="62.6" rx="16.75" fill="none" stroke="#60cdff" stroke-opacity="0.28" stroke-width="1"/>
      ${BRAND_ICON_MARK}
    </g>
  </g>

  <text x="142" y="68" font-family="'Segoe UI', 'Inter', 'DejaVu Sans', system-ui, sans-serif" font-size="30" font-weight="700" letter-spacing="0.2">
    <tspan fill="#0c2635">HGhub</tspan><tspan fill="url(#x-grad-light)">X</tspan>
  </text>
</svg>`;

function decodePng(buf) {
  if (!buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error("Expected PNG buffer from Chromium");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const kind = buf.toString("ascii", offset + 4, offset + 8);
    const body = buf.subarray(offset + 8, offset + 8 + len);
    if (kind === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      colorType = body[9];
      const interlace = body[12];
      if (depth !== 8 || ![2, 6].includes(colorType) || interlace !== 0) {
        throw new Error(`Unsupported PNG format (depth=${depth}, colorType=${colorType}, interlace=${interlace})`);
      }
    } else if (kind === "IDAT") {
      idat.push(body);
    }
    offset += len + 12;
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length !== (stride + 1) * height) {
    throw new Error("Unexpected PNG scanline length");
  }
  const pixels = Buffer.alloc(width * height * channels);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? row[x - channels] : 0;
      const above = prev[x];
      const corner = x >= channels ? prev[x - channels] : 0;
      let pred = 0;
      if (filter === 1) pred = left;
      else if (filter === 2) pred = above;
      else if (filter === 3) pred = Math.floor((left + above) / 2);
      else if (filter === 4) {
        const p = left + above - corner;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - above);
        const pc = Math.abs(p - corner);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? above : corner;
      } else if (filter !== 0) {
        throw new Error(`Unsupported PNG filter ${filter}`);
      }
      row[x] = (row[x] + pred) & 255;
    }
    row.copy(pixels, y * stride);
    prev = row;
  }
  return { width, height, channels, pixels };
}

function encodeBmp24({ width, height, channels, pixels }) {
  const rowBytes = width * 3;
  const rowStride = (rowBytes + 3) & ~3;
  const imageSize = rowStride * height;
  const fileSize = 54 + imageSize;
  const bmp = Buffer.alloc(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  bmp.write("BM", 0, "ascii");
  bmp.writeUInt32LE(fileSize, 2);
  bmp.writeUInt32LE(54, 10);

  // BITMAPINFOHEADER (40 bytes, bottom-up 24-bit BI_RGB)
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(0, 30);
  bmp.writeUInt32LE(imageSize, 34);
  bmp.writeInt32LE(7559, 38); // ~192 DPI (2x)
  bmp.writeInt32LE(7559, 42);

  for (let y = 0; y < height; y += 1) {
    const srcRow = (height - 1 - y) * width * channels;
    const dstRow = 54 + y * rowStride;
    for (let x = 0; x < width; x += 1) {
      const s = srcRow + x * channels;
      const d = dstRow + x * 3;
      bmp[d] = pixels[s + 2];     // B
      bmp[d + 1] = pixels[s + 1]; // G
      bmp[d + 2] = pixels[s];     // R
    }
  }
  return bmp;
}

async function resolveBrowser() {
  if (process.env.BROWSER_EXECUTABLE) return process.env.BROWSER_EXECUTABLE;
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (await access(candidate).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

async function renderSvgToBmp(browser, svg, width, height, targetPath, previewPngPath) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  try {
    await page.setContent(`<!doctype html><html><body style="margin:0;padding:0;overflow:hidden;background:#fff">${svg}</body></html>`);
    const png = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width, height } });
    if (previewPngPath) await writeFile(previewPngPath, png);
    const decoded = decodePng(png);
    if (decoded.width !== width || decoded.height !== height) {
      throw new Error(`Expected ${width}x${height}, got ${decoded.width}x${decoded.height}`);
    }
    const bmp = encodeBmp24(decoded);
    await writeFile(targetPath, bmp);
    console.log(`[nsis-art] wrote ${targetPath} (${width}x${height}, ${bmp.length} bytes)`);
  } finally {
    await page.close();
  }
}

await mkdir(outDir, { recursive: true });
const previewDir = process.env.NSIS_ART_PREVIEW_DIR || "";
if (previewDir) await mkdir(previewDir, { recursive: true });

const browser = await chromium.launch({ headless: true, executablePath: await resolveBrowser() });
try {
  await renderSvgToBmp(
    browser,
    SIDEBAR_SVG,
    328,
    628,
    join(outDir, "sidebar.bmp"),
    previewDir ? join(previewDir, "sidebar.png") : "",
  );
  await renderSvgToBmp(
    browser,
    HEADER_SVG,
    300,
    114,
    join(outDir, "header.bmp"),
    previewDir ? join(previewDir, "header.png") : "",
  );
} finally {
  await browser.close();
}
