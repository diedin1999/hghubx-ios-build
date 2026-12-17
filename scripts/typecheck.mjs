#!/usr/bin/env node
// Run all three TypeScript project checks concurrently while preserving full diagnostics.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

const TASKS = [
  { label: "tsconfig.json", args: ["--noEmit"] },
  { label: "tsconfig.node.json", args: ["--project", "tsconfig.node.json"] },
  { label: "tsconfig.tests.json", args: ["--project", "tsconfig.tests.json"] },
];

function resolveTscInvocation() {
  // Prefer TypeScript's JS entry via Node directly so Windows never hits .cmd spawn EINVAL
  // and `node scripts/typecheck.mjs` works even without pnpm on PATH.
  try {
    const entry = require.resolve("typescript/bin/tsc", { paths: [root] });
    if (existsSync(entry)) {
      return { command: process.execPath, prefixArgs: [entry], shell: false };
    }
  } catch {
    // Fall through to local .bin lookup.
  }

  const directEntry = join(root, "node_modules", "typescript", "bin", "tsc");
  if (existsSync(directEntry)) {
    return { command: process.execPath, prefixArgs: [directEntry], shell: false };
  }

  if (process.platform === "win32") {
    const binCmd = join(root, "node_modules", ".bin", "tsc.cmd");
    if (existsSync(binCmd)) {
      return { command: binCmd, prefixArgs: [], shell: true };
    }
    return { command: "pnpm.cmd", prefixArgs: ["exec", "tsc"], shell: true };
  }

  const binSh = join(root, "node_modules", ".bin", "tsc");
  if (existsSync(binSh)) {
    return { command: binSh, prefixArgs: [], shell: false };
  }
  return { command: "pnpm", prefixArgs: ["exec", "tsc"], shell: false };
}

function runTask(invocation, task) {
  return new Promise((resolve) => {
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...task.args], {
      cwd: root,
      env: process.env,
      shell: invocation.shell,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const finish = (code, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const ok = !spawnError && signal === null && code === 0;
      resolve({
        label: task.label,
        ok,
        code: code ?? (ok ? 0 : 1),
        signal,
        spawnError,
        stdout,
        stderr,
      });
    };

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (error) => finish(1, null, error));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

const invocation = resolveTscInvocation();
const results = await Promise.all(TASKS.map((task) => runTask(invocation, task)));

let failedCode = 0;
for (const result of results) {
  if (!result.ok) {
    if (failedCode === 0) failedCode = result.code || 1;
    const reason = result.spawnError
      ? result.spawnError.message
      : result.signal
        ? `terminated by ${result.signal}`
        : `exit code ${result.code}`;
    process.stderr.write(`\n[typecheck] ${result.label} failed (${reason})\n`);
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  } else {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
}

if (failedCode !== 0) {
  process.exit(failedCode);
}
