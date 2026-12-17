#!/usr/bin/env node
// Verifies Apple CI workflow (.github/workflows/release.yml)
// keeps desktop macOS decoupled from xcode-27 while iOS uses scripts/select-xcode-27.sh
// with patch/beta/RC version sorting and iphoneos27 SDK validation.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const selectorScript = path.join(root, "scripts", "select-xcode-27.sh");

function parseYamlFile(relPath) {
  const absPath = path.join(root, relPath);
  const content = fs.readFileSync(absPath, "utf8");

  const py = spawnSync(
    "python3",
    ["-c", "import json, sys, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))"],
    { input: content, encoding: "utf8" }
  );
  if (py.status === 0) {
    return JSON.parse(py.stdout);
  }

  const rb = spawnSync(
    "ruby",
    ["-ryaml", "-rjson", "-e", "puts JSON.generate(YAML.safe_load(STDIN.read))"],
    { input: content, encoding: "utf8" }
  );
  if (rb.status === 0) {
    return JSON.parse(rb.stdout);
  }

  throw new Error(
    `Unable to parse YAML for ${relPath}: python3/PyYAML (${py.stderr?.trim() || `exit ${py.status}`}) and ruby (${rb.stderr?.trim() || `exit ${rb.status}`}) both failed`
  );
}

function findRustCacheSteps(steps) {
  const matches = [];
  for (const step of steps ?? []) {
    if (typeof step?.uses === "string" && step.uses.startsWith("swatinem/rust-cache")) {
      matches.push({ step, key: step?.with?.key ?? null });
    }
  }
  return matches;
}

function findRustCacheKey(steps) {
  return findRustCacheSteps(steps)[0]?.key ?? null;
}

function normalizeNeeds(needs) {
  if (Array.isArray(needs)) {
    return needs;
  }
  if (typeof needs === "string") {
    return [needs];
  }
  return [];
}

const SELECTOR_PATTERN = /^(?:\.\/)?scripts\/select-xcode-27\.sh$/;
const BUILD_IOS_PATTERN = /^(?:\.\/)?scripts\/build-ios-unsigned\.sh$/;

function splitCommandSegments(runText) {
  const segments = [];
  let currentTokens = [];
  let buf = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  const flushToken = () => {
    if (hasToken) {
      currentTokens.push(buf);
      buf = "";
      hasToken = false;
    }
  };

  const flushSegment = () => {
    flushToken();
    if (currentTokens.length > 0) {
      segments.push(currentTokens);
      currentTokens = [];
    }
  };

  for (let i = 0; i < runText.length; i += 1) {
    const ch = runText[i];
    const next = runText[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        buf += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === "\\" && (next === "\n" || (next === "\r" && runText[i + 2] === "\n"))) {
        i += next === "\r" ? 2 : 1;
        continue;
      }
      if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) {
        buf += next;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        buf += ch;
      }
      continue;
    }

    if (ch === "\\" && (next === "\n" || (next === "\r" && runText[i + 2] === "\n"))) {
      i += next === "\r" ? 2 : 1;
      continue;
    }
    if (ch === "\\") {
      if (next !== undefined) {
        buf += next;
        hasToken = true;
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "#") {
      if (!hasToken) {
        while (i + 1 < runText.length && runText[i + 1] !== "\n") {
          i += 1;
        }
      } else {
        buf += ch;
      }
      continue;
    }
    if (ch === "\n") {
      flushSegment();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken();
      continue;
    }
    if (ch === ";" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      flushSegment();
      continue;
    }
    if (ch === "&" || ch === "|") {
      if (ch === "&" && hasToken && (buf.endsWith(">") || buf.endsWith("<"))) {
        buf += ch;
        continue;
      }
      flushSegment();
      if (next === ch) {
        i += 1;
      }
      continue;
    }

    buf += ch;
    hasToken = true;
  }

  flushSegment();
  return segments;
}

function isEnvAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function segmentInvokesCommand(tokens, targetPattern, depth = 0) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (
      isEnvAssignment(tok) ||
      tok === "!" ||
      tok === "if" ||
      tok === "then" ||
      tok === "elif" ||
      tok === "else" ||
      tok === "do"
    ) {
      idx += 1;
      continue;
    }
    if (tok === "time") {
      idx += 1;
      while (idx < tokens.length && tokens[idx] === "-p") {
        idx += 1;
      }
      continue;
    }
    if (tok === "command") {
      idx += 1;
      while (idx < tokens.length) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (/^-[p]+$/.test(flag)) {
          idx += 1;
          continue;
        }
        if (flag.startsWith("-")) {
          return false;
        }
        break;
      }
      continue;
    }
    break;
  }

  while (idx < tokens.length) {
    const rawCmd = tokens[idx];
    const baseCmd = path.posix.basename(rawCmd);

    if (targetPattern.test(rawCmd)) {
      return true;
    }

    if (baseCmd === "sudo") {
      idx += 1;
      while (idx < tokens.length) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (
          flag === "--preserve-env" ||
          /^--preserve-env=/.test(flag) ||
          flag === "--set-home" ||
          flag === "--non-interactive" ||
          flag === "--stdin" ||
          flag === "--background" ||
          flag === "--reset-timestamp" ||
          flag === "--login" ||
          flag === "--shell" ||
          flag === "--askpass" ||
          /^--(?:user|group|prompt|role|type|chdir|close-from|command-timeout)=/.test(
            flag
          ) ||
          /^-[EHSbknPsi]+$/.test(flag)
        ) {
          idx += 1;
          continue;
        }
        if (
          /^-[ugprtCDT]$/.test(flag) ||
          /^--(?:user|group|prompt|role|type|chdir|close-from|command-timeout)$/.test(
            flag
          )
        ) {
          if (typeof tokens[idx + 1] !== "string") {
            return false;
          }
          idx += 2;
          continue;
        }
        if (flag.startsWith("-")) {
          return false;
        }
        break;
      }
      continue;
    }

    if (baseCmd === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const tok = tokens[idx];
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (
          tok === "--ignore-environment" ||
          /^--(?:unset|chdir)=/.test(tok) ||
          /^-i+$/.test(tok)
        ) {
          idx += 1;
          continue;
        }
        if (/^-[uCP]$/.test(tok) || /^--(?:unset|chdir)$/.test(tok)) {
          if (typeof tokens[idx + 1] !== "string") {
            return false;
          }
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          return false;
        }
        if (isEnvAssignment(tok)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (baseCmd === "exec") {
      idx += 1;
      while (idx < tokens.length) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (flag === "-a") {
          if (typeof tokens[idx + 1] !== "string") {
            return false;
          }
          idx += 2;
          continue;
        }
        if (/^-[cl]+$/.test(flag)) {
          idx += 1;
          continue;
        }
        if (flag.startsWith("-")) {
          return false;
        }
        break;
      }
      continue;
    }

    if (baseCmd === "bash" || baseCmd === "sh") {
      let hasCFlag = false;
      let hasNonExecWithoutC = false;
      idx += 1;
      while (idx < tokens.length) {
        const flag = tokens[idx];
        if (flag === "--") {
          idx += 1;
          break;
        }
        if (flag.startsWith("--")) {
          if (
            flag === "--norc" ||
            flag === "--noprofile" ||
            flag === "--posix" ||
            flag === "--login" ||
            flag === "--restricted" ||
            flag === "--noediting" ||
            flag === "--verbose" ||
            flag === "--xtrace"
          ) {
            idx += 1;
            continue;
          }
          if (flag === "--rcfile" || flag === "--init-file") {
            if (typeof tokens[idx + 1] !== "string") {
              return false;
            }
            idx += 2;
            continue;
          }
          if (flag === "--pretty-print") {
            hasNonExecWithoutC = true;
            idx += 1;
            continue;
          }
          return false;
        }
        if ((flag.startsWith("-") || flag.startsWith("+")) && flag.length >= 2) {
          const isMinus = flag.startsWith("-");
          const optArgChecks = [];
          for (const ch of flag.slice(1)) {
            if ("euxlirvhBHPTCabfkmp".includes(ch)) {
              continue;
            }
            if (ch === "c" && isMinus) {
              hasCFlag = true;
              continue;
            }
            if (ch === "s" && isMinus) {
              hasNonExecWithoutC = true;
              continue;
            }
            if (ch === "o" || ch === "O") {
              optArgChecks.push(ch === "o" && isMinus);
              continue;
            }
            return false;
          }
          if (optArgChecks.length > 0) {
            for (let k = 0; k < optArgChecks.length; k += 1) {
              const optName = tokens[idx + 1 + k];
              if (typeof optName !== "string") {
                return false;
              }
              if (optArgChecks[k] && optName === "noexec") {
                return false;
              }
            }
            idx += 1 + optArgChecks.length;
          } else {
            idx += 1;
          }
          continue;
        }
        break;
      }
      if (hasCFlag) {
        const inlineScript = tokens[idx];
        if (typeof inlineScript === "string" && depth < 3) {
          return hasUncommentedCommand(inlineScript, targetPattern, depth + 1);
        }
        return false;
      }
      if (hasNonExecWithoutC) {
        return false;
      }
      return typeof tokens[idx] === "string" && targetPattern.test(tokens[idx]);
    }

    if (rawCmd === "." || rawCmd === "source") {
      idx += 1;
      if (tokens[idx] === "--") {
        idx += 1;
      }
      return idx < tokens.length && targetPattern.test(tokens[idx]);
    }

    return false;
  }

  return false;
}

function hasUncommentedCommand(runText, pattern, depth = 0) {
  if (typeof runText !== "string") {
    return false;
  }
  for (const tokens of splitCommandSegments(runText)) {
    if (segmentInvokesCommand(tokens, pattern, depth)) {
      return true;
    }
  }
  return false;
}

function checkWorkflows(errors) {
  const workflows = [".github/workflows/release.yml"];
  for (const relPath of workflows) {
    let doc;
    try {
      doc = parseYamlFile(relPath);
    } catch (err) {
      errors.push(`${relPath}: ${err.message}`);
      continue;
    }

    const jobs = doc?.jobs ?? {};
    const macosBuildJob = jobs["macos-build"];
    if (!macosBuildJob) {
      errors.push(`${relPath}: missing jobs.macos-build`);
    } else {
      const macBuildCacheKey = findRustCacheKey(macosBuildJob.steps);
      if (macBuildCacheKey !== "macos-${{ matrix.target }}") {
        errors.push(
          `${relPath}: jobs.macos-build rust-cache with.key must be "macos-\${{ matrix.target }}", got ${JSON.stringify(macBuildCacheKey)}`
        );
      }
    }

    const macosJob = jobs.macos;
    if (!macosJob) {
      errors.push(`${relPath}: missing jobs.macos`);
    } else if (!normalizeNeeds(macosJob.needs).includes("macos-build")) {
      errors.push(`${relPath}: jobs.macos.needs must include "macos-build"`);
    }

    for (const [jobId, job] of Object.entries(jobs)) {
      if (jobId !== "macos" && !jobId.startsWith("macos-")) {
        continue;
      }
      if (job?.["runs-on"] !== "macos-latest") {
        errors.push(
          `${relPath}: jobs.${jobId}.runs-on must be "macos-latest", got ${JSON.stringify(job?.["runs-on"])}`
        );
      }
      for (const { key } of findRustCacheSteps(job?.steps)) {
        if (typeof key !== "string" || !key.startsWith("macos") || key === "ios-xcode27") {
          errors.push(
            `${relPath}: jobs.${jobId} rust-cache with.key must start with "macos" and stay decoupled from "ios-xcode27", got ${JSON.stringify(key)}`
          );
        }
      }
      for (const step of job?.steps ?? []) {
        const hay = `${step?.name ?? ""}\n${step?.run ?? ""}\n${step?.uses ?? ""}`;
        if (/xcode-27|xcode-select|select-xcode-27\.sh/i.test(hay)) {
          errors.push(
            `${relPath}: jobs.${jobId} step "${step?.name ?? "<unnamed>"}" must not reference xcode-27, xcode-select, or select-xcode-27.sh`
          );
        }
      }
    }

    const iosJob = doc?.jobs?.ios;
    if (!iosJob) {
      errors.push(`${relPath}: missing jobs.ios`);
    } else {
      if (iosJob["runs-on"] !== "xcode-27") {
        errors.push(`${relPath}: jobs.ios.runs-on must be "xcode-27", got ${JSON.stringify(iosJob["runs-on"])}`);
      }
      const iosCacheKey = findRustCacheKey(iosJob.steps);
      if (iosCacheKey !== "ios-xcode27") {
        errors.push(`${relPath}: jobs.ios rust-cache with.key must be "ios-xcode27", got ${JSON.stringify(iosCacheKey)}`);
      }
      const steps = iosJob.steps ?? [];
      const selectorIndex = steps.findIndex((step) =>
        hasUncommentedCommand(step?.run, SELECTOR_PATTERN)
      );
      if (selectorIndex === -1) {
        errors.push(`${relPath}: jobs.ios must include an active (non-comment) step invoking scripts/select-xcode-27.sh`);
      } else {
        const setupIosIndex = steps.findIndex(
          (step) => typeof step?.uses === "string" && step.uses.includes("setup-ios-project")
        );
        if (setupIosIndex === -1) {
          errors.push(`${relPath}: jobs.ios must include setup-ios-project step`);
        } else if (selectorIndex >= setupIosIndex) {
          errors.push(`${relPath}: jobs.ios scripts/select-xcode-27.sh step must precede setup-ios-project`);
        }

        const buildIosIndex = steps.findIndex((step) =>
          hasUncommentedCommand(step?.run, BUILD_IOS_PATTERN)
        );
        if (buildIosIndex === -1) {
          errors.push(`${relPath}: jobs.ios must include build-ios-unsigned.sh step`);
        } else if (selectorIndex >= buildIosIndex) {
          errors.push(`${relPath}: jobs.ios scripts/select-xcode-27.sh step must precede build-ios-unsigned.sh`);
        }
      }
    }
  }
}

function makeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function setupMockEnv(tempRoot) {
  const binDir = path.join(tempRoot, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const selectLog = path.join(tempRoot, "xcode-select.log");
  const plistBuddy = path.join(binDir, "PlistBuddy");

  makeExecutable(
    path.join(binDir, "sudo"),
    "#!/usr/bin/env bash\nexec \"$@\"\n"
  );
  makeExecutable(
    path.join(binDir, "xcode-select"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${selectLog}"\n`
  );
  makeExecutable(
    path.join(binDir, "xcodebuild"),
    `#!/usr/bin/env bash
case "$1" in
  -version)
    printf '%s\\n' "\${MOCK_XCODE_VERSION:-Xcode 27.1}"
    ;;
  -showsdks)
    printf '%s\\n' "\${MOCK_SHOWSDKS:-}"
    ;;
  *)
    exit 1
    ;;
esac
`
  );
  makeExecutable(
    plistBuddy,
    `#!/usr/bin/env bash
if [ "$1" = "-c" ] && [ "$2" = "Print :CFBundleShortVersionString" ]; then
  printf '%s\\n' "\${MOCK_PLIST_VERSION:-}"
  exit 0
fi
exit 1
`
  );

  return { binDir, plistBuddy, selectLog };
}

function runSelector(appsDir, mockEnv, extraEnv = {}) {
  if (fs.existsSync(mockEnv.selectLog)) {
    fs.rmSync(mockEnv.selectLog);
  }
  const res = spawnSync("bash", [selectorScript], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${mockEnv.binDir}:${process.env.PATH}`,
      XCODE_APPLICATIONS_DIR: appsDir,
      PLISTBUDDY_BIN: mockEnv.plistBuddy,
      ...extraEnv,
    },
  });
  const selected = fs.existsSync(mockEnv.selectLog)
    ? fs.readFileSync(mockEnv.selectLog, "utf8").trim()
    : "";
  return { ...res, selected };
}

function createFakeBundle(appsDir, name, withDeveloper = true) {
  const appPath = path.join(appsDir, name);
  if (withDeveloper) {
    fs.mkdirSync(path.join(appPath, "Contents", "Developer"), { recursive: true });
  } else {
    fs.mkdirSync(path.join(appPath, "Contents"), { recursive: true });
  }
  return appPath;
}

function testSelectorScript(errors) {
  if (!fs.existsSync(selectorScript)) {
    errors.push("scripts/select-xcode-27.sh does not exist");
    return;
  }

  const stat = fs.statSync(selectorScript);
  if ((stat.mode & 0o111) === 0) {
    errors.push("scripts/select-xcode-27.sh is not executable");
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hghubx-apple-ci-"));
  try {
    const mockEnv = setupMockEnv(tempRoot);
    const validSdks = [
      "iOS SDKs:",
      "\tiOS 27.1                      \t-sdk iphoneos27.1",
      "iOS Simulator SDKs:",
      "\tiOS Simulator 27.1            \t-sdk iphonesimulator27.1",
    ].join("\n");

    // (a) Patch/beta/RC/hyphenated sorting & selection, ignoring 26.4 and 270
    const ordered = [
      "Xcode_27_beta.app",
      "Xcode_27_RC.app",
      "Xcode_27.app",
      "Xcode_27.0.1.app",
      "Xcode_27.1_beta_2.app",
      "Xcode_27.1_RC.app",
      "Xcode-27.1.app",
      "Xcode-27.1.1.app",
    ];
    for (let i = 0; i < ordered.length; i += 1) {
      const appsDir = path.join(tempRoot, `case-a-${i}`);
      createFakeBundle(appsDir, "Xcode_26.4.app", true);
      createFakeBundle(appsDir, "Xcode_270.app", true);
      for (let j = 0; j <= i; j += 1) {
        createFakeBundle(appsDir, ordered[j], true);
      }
      const res = runSelector(appsDir, mockEnv, { MOCK_SHOWSDKS: validSdks });
      const expected = `-s ${path.join(appsDir, ordered[i], "Contents", "Developer")}`;
      if (res.status !== 0 || res.selected !== expected) {
        errors.push(
          `select-xcode-27 (a.${i}): expected exit 0 and "${expected}", got status=${res.status}, selected="${res.selected}", stderr="${res.stderr.trim()}"`
        );
      }
    }

    // (b) Standalone Xcode.app fallback via PlistBuddy
    {
      const appsDir = path.join(tempRoot, "case-b");
      createFakeBundle(appsDir, "Xcode_26.4.app", true);
      createFakeBundle(appsDir, "Xcode.app", true);
      const okRes = runSelector(appsDir, mockEnv, {
        MOCK_PLIST_VERSION: "27.1",
        MOCK_SHOWSDKS: validSdks,
      });
      const expected = `-s ${path.join(appsDir, "Xcode.app", "Contents", "Developer")}`;
      if (okRes.status !== 0 || okRes.selected !== expected) {
        errors.push(
          `select-xcode-27 (b.ok): expected exit 0 and "${expected}", got status=${okRes.status}, selected="${okRes.selected}"`
        );
      }

      const badRes = runSelector(appsDir, mockEnv, {
        MOCK_PLIST_VERSION: "26.4",
        MOCK_SHOWSDKS: validSdks,
      });
      if (badRes.status === 0) {
        errors.push("select-xcode-27 (b.non27): expected non-zero exit when Xcode.app is 26.4");
      }
    }

    // (b.coexist) Xcode.app (27.1 via PlistBuddy) outranks Xcode_27_beta.app
    {
      const appsDir = path.join(tempRoot, "case-b-coexist");
      createFakeBundle(appsDir, "Xcode_27_beta.app", true);
      createFakeBundle(appsDir, "Xcode.app", true);
      const res = runSelector(appsDir, mockEnv, {
        MOCK_PLIST_VERSION: "27.1",
        MOCK_SHOWSDKS: validSdks,
      });
      const expected = `-s ${path.join(appsDir, "Xcode.app", "Contents", "Developer")}`;
      if (res.status !== 0 || res.selected !== expected) {
        errors.push(
          `select-xcode-27 (b.coexist): expected exit 0 and "${expected}", got status=${res.status}, selected="${res.selected}"`
        );
      }
    }

    // (c) Missing Xcode 27 bundle -> exits non-zero
    {
      const appsDir = path.join(tempRoot, "case-c");
      createFakeBundle(appsDir, "Xcode_26.4.app", true);
      createFakeBundle(appsDir, "Xcode_270.app", true);
      createFakeBundle(appsDir, "Xcode_27_beta.app", false);
      const res = runSelector(appsDir, mockEnv, { MOCK_SHOWSDKS: validSdks });
      if (res.status === 0) {
        errors.push("select-xcode-27 (c): expected non-zero exit when no valid Xcode 27 bundle exists");
      }
    }

    // (d) xcodebuild -showsdks lacking iphoneos27 -> exits non-zero
    {
      const appsDir = path.join(tempRoot, "case-d");
      createFakeBundle(appsDir, "Xcode_27.1_RC.app", true);
      const badSdks = [
        "iOS SDKs:",
        "\tiOS 26.4                      \t-sdk iphoneos26.4",
        "iOS Simulator SDKs:",
        "\tiOS Simulator 27.1            \t-sdk iphonesimulator27.1",
      ].join("\n");
      const res = runSelector(appsDir, mockEnv, { MOCK_SHOWSDKS: badSdks });
      if (res.status === 0) {
        errors.push("select-xcode-27 (d): expected non-zero exit when iphoneos27 SDK is missing");
      }
    }

    // (e) Valid Xcode_27.1_RC.app + -sdk iphoneos27.1 -> exits 0, exact xcode-select -s, no warning;
    //     and -sdk iphoneos27.0 only -> exits 0 with ::warning::
    {
      const appsDir = path.join(tempRoot, "case-e");
      createFakeBundle(appsDir, "Xcode_27.1_RC.app", true);
      const res271 = runSelector(appsDir, mockEnv, { MOCK_SHOWSDKS: validSdks });
      const expected = `-s ${path.join(appsDir, "Xcode_27.1_RC.app", "Contents", "Developer")}`;
      if (res271.status !== 0 || res271.selected !== expected || res271.stdout.includes("::warning::")) {
        errors.push(
          `select-xcode-27 (e.27.1): expected exit 0 without warning and "${expected}", got status=${res271.status}, selected="${res271.selected}"`
        );
      }

      const sdks270 = "iOS SDKs:\n\tiOS 27.0                      \t-sdk iphoneos27.0";
      const res270 = runSelector(appsDir, mockEnv, { MOCK_SHOWSDKS: sdks270 });
      if (res270.status !== 0 || !res270.stdout.includes("::warning::")) {
        errors.push("select-xcode-27 (e.27.0): expected exit 0 with ::warning:: for iphoneos27.0 only");
      }

      const sdks2711 = "iOS SDKs:\n\tiOS 27.1.1                    \t-sdk iphoneos27.1.1";
      const res2711 = runSelector(appsDir, mockEnv, { MOCK_SHOWSDKS: sdks2711 });
      if (res2711.status !== 0 || res2711.selected !== expected || res2711.stdout.includes("::warning::")) {
        errors.push(
          `select-xcode-27 (e.27.1.1): expected exit 0 without warning and "${expected}", got status=${res2711.status}, selected="${res2711.selected}", stdout="${res2711.stdout.trim()}"`
        );
      }

      const sdks2701 = "iOS SDKs:\n\tiOS 27.0.1                    \t-sdk iphoneos27.0.1";
      const res2701 = runSelector(appsDir, mockEnv, { MOCK_SHOWSDKS: sdks2701 });
      if (res2701.status !== 0 || !res2701.stdout.includes("::warning::")) {
        errors.push("select-xcode-27 (e.27.0.1): expected exit 0 with ::warning:: for iphoneos27.0.1 only");
      }
    }

    // (f) gm / golden_master outranks RC2, while GA outranks gm
    {
      const appsDirRcVsGm = path.join(tempRoot, "case-f-rc-gm");
      createFakeBundle(appsDirRcVsGm, "Xcode_27.1_RC2.app", true);
      createFakeBundle(appsDirRcVsGm, "Xcode_27.1_gm.app", true);
      const gmRes = runSelector(appsDirRcVsGm, mockEnv, { MOCK_SHOWSDKS: validSdks });
      const expectedGm = `-s ${path.join(appsDirRcVsGm, "Xcode_27.1_gm.app", "Contents", "Developer")}`;
      if (gmRes.status !== 0 || gmRes.selected !== expectedGm) {
        errors.push(
          `select-xcode-27 (f.rc-vs-gm): expected exit 0 and "${expectedGm}", got status=${gmRes.status}, selected="${gmRes.selected}"`
        );
      }

      const appsDirGmVsGa = path.join(tempRoot, "case-f-gm-ga");
      createFakeBundle(appsDirGmVsGa, "Xcode_27.1_gm.app", true);
      createFakeBundle(appsDirGmVsGa, "Xcode_27.1.app", true);
      const gaRes = runSelector(appsDirGmVsGa, mockEnv, { MOCK_SHOWSDKS: validSdks });
      const expectedGa = `-s ${path.join(appsDirGmVsGa, "Xcode_27.1.app", "Contents", "Developer")}`;
      if (gaRes.status !== 0 || gaRes.selected !== expectedGa) {
        errors.push(
          `select-xcode-27 (f.gm-vs-ga): expected exit 0 and "${expectedGa}", got status=${gaRes.status}, selected="${gaRes.selected}"`
        );
      }
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function testCommandMatching(errors) {
  const cases = [
    ["echo scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ['echo "scripts/select-xcode-27.sh"', SELECTOR_PATTERN, false],
    ['echo "foo # bar"\nbash scripts/select-xcode-27.sh', SELECTOR_PATTERN, true],
    ["printf '%s\\n' scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["cat scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["true;# scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["true && # scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["# bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -c 'echo scripts/select-xcode-27.sh'", SELECTOR_PATTERN, false],
    ["command -v scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["command -V scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -n scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sh -n scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -en scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -o noexec scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -eo noexec -c 'bash scripts/select-xcode-27.sh'", SELECTOR_PATTERN, false],
    ["bash -s scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -es scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sh -s scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -D scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --dump-strings scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --dump-po-strings scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --version scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --help scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --rcfile scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --init-file scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --pretty-print scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --rpm-requires scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --rcfile=/dev/null scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --init-file=/dev/null scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash --unknown-flag scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["bash -t scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["command -pv scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["env --help bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["env -S true bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ['env --split-string="echo nope" bash scripts/select-xcode-27.sh', SELECTOR_PATTERN, false],
    ["env -0 bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["env --null bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sudo -v bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sudo -l bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sudo -K bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sudo --remove-timestamp bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sudo -U root bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["sudo --other-user=root bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, false],
    ["echo scripts/build-ios-unsigned.sh", BUILD_IOS_PATTERN, false],
    ["command -v scripts/build-ios-unsigned.sh", BUILD_IOS_PATTERN, false],
    ["bash -s scripts/build-ios-unsigned.sh", BUILD_IOS_PATTERN, false],
    ["bash --rcfile scripts/build-ios-unsigned.sh", BUILD_IOS_PATTERN, false],
    ["bash --pretty-print scripts/build-ios-unsigned.sh", BUILD_IOS_PATTERN, false],
    ["true;# scripts/build-ios-unsigned.sh", BUILD_IOS_PATTERN, false],
    ["bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["command bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["command -p bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["bash --noprofile scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["bash --rcfile /dev/null scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["bash --init-file /dev/null scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["bash --pretty-print -c 'bash scripts/select-xcode-27.sh'", SELECTOR_PATTERN, true],
    ["bash -O extglob scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["bash -oc errexit 'bash scripts/select-xcode-27.sh'", SELECTOR_PATTERN, true],
    ["bash -sc 'bash scripts/select-xcode-27.sh'", SELECTOR_PATTERN, true],
    ['bash "scripts/select-xcode-27.sh"', SELECTOR_PATTERN, true],
    ["bash -e scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["bash -euo pipefail ./scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ['sh "scripts/select-xcode-27.sh"', SELECTOR_PATTERN, true],
    [". scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["source scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["exec sudo -E env FOO=1 bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["./scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ["true && bash scripts/select-xcode-27.sh", SELECTOR_PATTERN, true],
    ['bash scripts/build-ios-unsigned.sh "$APP_VERSION"', BUILD_IOS_PATTERN, true],
    ['sh -e "./scripts/build-ios-unsigned.sh" "3.3.2"', BUILD_IOS_PATTERN, true],
  ];

  for (const [snippet, pattern, expected] of cases) {
    const actual = hasUncommentedCommand(snippet, pattern);
    if (actual !== expected) {
      errors.push(
        `command-matching (${JSON.stringify(snippet)}): expected ${expected}, got ${actual}`
      );
    }
  }
}

const errors = [];
testCommandMatching(errors);
checkWorkflows(errors);
testSelectorScript(errors);

if (errors.length > 0) {
  console.error(`apple-workflows: ${errors.length} check(s) failed:`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

// Sanity check that bash -n passes on select-xcode-27.sh
execFileSync("bash", ["-n", selectorScript], { stdio: "inherit" });
console.log("apple-workflows: ok (release.yml, scripts/select-xcode-27.sh)");
