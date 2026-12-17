#!/usr/bin/env node
// Fast zero-browser unit test runner for LAN sync merge engine, peer sorting, and QR/manual parser.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let vite;

try {
  vite = await createServer({
    root,
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  const mod = await vite.ssrLoadModule("/tests/lan-sync-merge.ts");
  const result = mod.runLanSyncMergeTests();
  console.log(`PASS: ${result.passed} LAN sync merge scenarios (${result.scenarios.join(", ")})`);
} finally {
  await vite?.close();
}
