#!/usr/bin/env node
// Runs the stable browser fixtures that do not need ffmpeg, a real Tauri app,
// or upstream network access. Full playback stays in its own workflow.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Each entry is [name, script, weightSec] (measured on ubuntu-24.04 CI) so
// `--shard` balances shards greedily by runtime instead of uneven modulo splits.
const tests = [
  ["api-loading", "scripts/test-api-loading.mjs", 14],
  ["channel-autoload-badges", "scripts/test-channel-autoload-badges.mjs", 18],
  ["storage-migration", "scripts/test-storage-migration.mjs", 14],
  ["line-selection", "scripts/test-line-selection.mjs", 13],
  ["diagnostic-copy", "scripts/test-diagnostic-copy.mjs", 20],
  ["ui-feedback", "scripts/test-ui-feedback.mjs", 23],
  ["home-refresh-toast", "scripts/test-home-refresh-toast.mjs", 4],
  ["profile-swipe", "scripts/test-profile-swipe.mjs", 6],
  ["channel-swipe", "scripts/test-channel-swipe.mjs", 13],
  ["posts-tabs", "scripts/test-posts-tabs.mjs", 6],
  ["category-hitbox", "scripts/test-category-hitbox.mjs", 5],
  ["haptic-tap", "scripts/test-haptic-tap.mjs", 6],
  ["metric-sort", "scripts/test-metric-sort.mjs", 6],
  ["home-controls", "tests/test-home-controls.mjs", 13],
  ["playback-lock", "scripts/test-playback-lock.mjs", 33],
  ["mobile-orientation", "scripts/test-mobile-orientation.mjs", 6],
  ["duo-layout", "scripts/test-duo-layout.mjs", 12],
  ["comments-autoload", "scripts/test-comments-autoload.mjs", 3],
  ["rank-swipe", "scripts/test-rank-swipe.mjs", 5],
  ["search-tab-swipe", "scripts/test-search-tab-swipe.mjs", 6],
  ["search-nav-reset", "scripts/test-search-nav-reset.mjs", 5],
  ["search-hot-tags", "scripts/test-search-hot-tags.mjs", 4],
  ["search-authors", "scripts/test-search-authors.mjs", 16],
  ["profile-nav-reset", "scripts/test-profile-nav-reset.mjs", 8],
  ["account-sync", "scripts/test-account-sync-empty-state.mjs", 28],
  ["favorite-status-counts", "scripts/test-favorite-status-counts.mjs", 5],
  ["favorite-cache", "scripts/test-favorite-cache.mjs", 12],
  ["picture-enhancement", "scripts/test-picture-enhancement.mjs", 8],
  ["i18n", "scripts/test-i18n.mjs", 6],
  ["cross-origin-redirect", "scripts/test-cross-origin-redirect.mjs", 5],
  ["error-boundary", "scripts/test-error-boundary.mjs", 3],
  ["ui-resilience", "scripts/test-ui-resilience.mjs", 5],
  ["ios-native-media", "scripts/test-ios-native-media.mjs", 23],
  ["inplace-search-back", "scripts/test-inplace-search-back.mjs", 9],
  ["network-settings", "scripts/test-network-settings.mjs", 9],
  ["lan-sync-merge", "scripts/test-lan-sync-merge.mjs", 2],
];

function selectShard(entries, shardIndex, shardTotal) {
  const buckets = Array.from({ length: shardTotal }, () => ({ weight: 0, indices: [] }));
  const order = entries
    .map((entry, idx) => ({ idx, weight: entry[2] ?? 1 }))
    .sort((a, b) => b.weight - a.weight || a.idx - b.idx);
  for (const { idx, weight } of order) {
    let target = buckets[0];
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].weight < target.weight) target = buckets[i];
    }
    target.weight += weight;
    target.indices.push(idx);
  }
  return buckets[shardIndex - 1].indices
    .sort((a, b) => a - b)
    .map((idx) => entries[idx]);
}

const failed = [];
const args = process.argv.slice(2).filter((arg) => arg !== "--");
let shardSpec = null;
let listOnly = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--list") {
    listOnly = true;
  } else if (arg === "--shard") {
    shardSpec = args[++i] ?? "";
  } else if (arg.startsWith("--shard=")) {
    shardSpec = arg.slice("--shard=".length);
  } else {
    console.error(`Unknown argument: ${arg}`);
    console.error("Usage: node scripts/test-smoke.mjs [--shard <index>/<total>] [--list]");
    process.exit(2);
  }
}

let selected = tests;
let shardLabel = "";
if (shardSpec !== null) {
  const match = /^(\d+)\/(\d+)$/.exec(shardSpec);
  const index = match ? Number(match[1]) : 0;
  const total = match ? Number(match[2]) : 0;
  if (!match || total < 1 || index < 1 || index > total || total > tests.length) {
    console.error(`Invalid --shard value "${shardSpec}". Expected <1..N>/<N> with 1 <= N <= ${tests.length}.`);
    process.exit(2);
  }
  selected = selectShard(tests, index, total);
  shardLabel = `[${index}/${total}]`;
}

if (listOnly) {
  console.log(`smoke${shardLabel}: ${selected.length}/${tests.length} fixtures: ${selected.map(([name]) => name).join(", ")}`);
  process.exit(0);
}

console.log(`smoke${shardLabel}: running ${selected.length} of ${tests.length} fixtures`);
for (const [name, script] of selected) {
  console.log(`\n=== ${name} ===`);
  const result = spawnSync(process.execPath, [resolve(root, script)], {
    cwd: root,
    env: process.env,
    stdio: "inherit",
    timeout: 8 * 60 * 1000,
    killSignal: "SIGKILL",
  });
  if (result.error) {
    console.error(`FAIL ${name}: ${result.error.message}`);
    failed.push(name);
    continue;
  }
  if (result.status !== 0) {
    console.error(`FAIL ${name}: exit ${result.status ?? "signal"}${result.signal ? ` (${result.signal})` : ""}`);
    failed.push(name);
    continue;
  }
  console.log(`PASS ${name}`);
}

if (failed.length) {
  console.error(`\nsmoke${shardLabel}: ${failed.length} of ${selected.length} failed (${failed.join(", ")})`);
  process.exit(1);
}
console.log(`\nsmoke${shardLabel}: ${selected.length}/${selected.length} passed`);
