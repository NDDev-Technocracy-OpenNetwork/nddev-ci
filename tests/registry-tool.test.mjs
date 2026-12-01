import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveSelectionEnvironment } from "../actions/hosted-sdk/run.mjs";
import { prepareMergeStopTools } from "../actions/merge-stops/prepare-tools.mjs";
import { prepareSecurityTools } from "../actions/security-tools/run.mjs";
import { prepareScanner } from "../lib/dependency-scan.mjs";
import { checkTool, findManagedTool, loadRegistrySnapshot, resolveTool } from "../lib/registry-resolve.mjs";
import { resolveBetterleaksVersion } from "../lib/secret-scan.mjs";

function installToolStub(cache, name, version, banner) {
  const dir = path.join(cache, name, version, process.arch);
  mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(banner)}\n`, { mode: 0o755 });
  return bin;
}

function installManagedSuite(cache, overrides = {}) {
  const specs = {
    betterleaks: ["1.11.0", "1.11.0"],
    poutine: ["1.2.0", "poutine 1.2.0"],
    committed: ["1.1.13", "committed 1.1.13"],
    actionlint: ["1.7.13", "1.7.13"],
    shellcheck: ["0.11.1", "ShellCheck\nversion: 0.11.1"],
    zizmor: ["1.33.0", "zizmor 1.33.0"],
    jscpd: ["5.5.0", "5.5.0"],
    "osv-scanner": ["2.8.0", "osv-scanner version: 2.8.0"],
    trufflehog: ["3.101.0", "trufflehog 3.101.0"],
    kingfisher: ["2.20.0", "kingfisher 2.20.0"],
    syft: ["1.58.0", "syft 1.58.0"],
    grype: ["0.123.0", "grype 0.123.0"],
    trivy: ["0.77.0", "Version: 0.77.0"],
    ...overrides,
  };
  const installed = {};
  for (const [name, [version, banner]] of Object.entries(specs)) {
    installed[name] = installToolStub(cache, name, version, banner);
  }
  return installed;
}

function writeSnapshot(dir, toml, commit = "b".repeat(40)) {
  const file = path.join(dir, "registry.json");
  writeFileSync(file, JSON.stringify({
    schema_version: 1,
    registry_commit: commit,
    technologies_toml: toml,
  }));
  return file;
}

const toolToml = `
[technologies.betterleaks]
kind = "tool"
lines = [{ version = "1.11.0", role = "latest" }]

[technologies.poutine]
kind = "tool"
lines = [{ version = "1.2.0", role = "latest" }]

[technologies.committed]
kind = "tool"
lines = [{ version = "1.1.13", role = "latest" }]

[technologies.actionlint]
kind = "tool"
lines = [{ version = "1.7.13", role = "latest" }]

[technologies.shellcheck]
kind = "tool"
lines = [{ version = "0.11.1", role = "latest" }]

[technologies.zizmor]
kind = "tool"
lines = [{ version = "1.33.0", role = "latest" }]

[technologies.jscpd]
kind = "tool"
lines = [{ version = "5.5.0", role = "latest" }]

[technologies.osv-scanner]
kind = "tool"
lines = [{ version = "2.8.0", role = "latest" }]

[technologies.trufflehog]
kind = "tool"
lines = [{ version = "3.101.0", role = "latest" }]

[technologies.kingfisher]
kind = "tool"
lines = [{ version = "2.20.0", role = "latest" }]

[technologies.syft]
kind = "tool"
lines = [{ version = "1.58.0", role = "latest" }]

[technologies.grype]
kind = "tool"
lines = [{ version = "0.123.0", role = "latest" }]

[technologies.trivy]
kind = "tool"
lines = [{ version = "0.77.0", role = "latest" }]

[technologies.cargo-nextest]
kind = "toolchain"
lines = [{ version = "0.9.155", role = "latest" }]
`;

test("tool kind resolves bare tool names and verifies versions against registry snapshot", () => {
  const root = mkdtempSync(path.join(tmpdir(), "reg-tool-"));
  try {
    const snapPath = writeSnapshot(root, toolToml);
    const snapshot = loadRegistrySnapshot({ NDDEV_CI_REGISTRY_SNAPSHOT: snapPath });

    assert.equal(resolveTool(snapshot, "betterleaks").version, "1.11.0");
    assert.equal(checkTool(snapshot, "osv-scanner", "2.8.0").version, "2.8.0");
    assert.equal(resolveTool(snapshot, "cargo-nextest").version, "0.9.155");
    assert.throws(() => checkTool(snapshot, "betterleaks", "1.10.1"), /outside the snapshot/);

    const resolved = resolveSelectionEnvironment({
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_TOOLS: "cargo-nextest,betterleaks@1.11.0",
      NDDEV_CI_REGISTRY_SNAPSHOT: snapPath,
    });
    assert.equal(resolved.tools, "cargo-nextest@0.9.155,betterleaks@1.11.0");

    assert.throws(() => resolveSelectionEnvironment({
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_TOOLS: "betterleaks@1.10.1",
      NDDEV_CI_REGISTRY_SNAPSHOT: snapPath,
    }), /outside the snapshot/);

    assert.equal(resolveBetterleaksVersion({ NDDEV_CI_REGISTRY_SNAPSHOT: snapPath }), "1.11.0");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed merge-stops, security-tools and dependency-scan resolve tools from RUNNER_TOOL_CACHE and snapshot", {
  skip: process.platform !== "linux",
}, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "reg-tool-managed-"));
  try {
    const cache = path.join(root, "cache");
    const temp = path.join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const { "osv-scanner": osvBin } = installManagedSuite(cache);

    const snapPath = writeSnapshot(root, toolToml);
    const managedEnv = {
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TOOL_CACHE: cache,
      RUNNER_TEMP: temp,
      NDDEV_CI_REGISTRY_SNAPSHOT: snapPath,
      PATH: path.join(root, "empty"),
    };

    const mergeResult = prepareMergeStopTools({ ...managedEnv, NEW_CLONES: "true" });
    assert.equal(mergeResult.versions.betterleaks, "1.11.0");
    assert.equal(mergeResult.versions.jscpd, "5.5.0");
    assert.equal(mergeResult.versions.zizmor, "1.33.0");

    const ghEnv = path.join(root, "sec-env");
    const ghPath = path.join(root, "sec-path");
    const secResult = prepareSecurityTools({ ...managedEnv, GITHUB_ENV: ghEnv, GITHUB_PATH: ghPath });
    assert.equal(secResult.versions.trufflehog, "3.101.0");
    assert.equal(secResult.versions.trivy, "0.77.0");
    const exported = readFileSync(ghEnv, "utf8");
    assert.match(exported, /^TRUFFLEHOG_VERSION=3\.101\.0$/m);
    assert.match(exported, /^TRIVY_VERSION=0\.77\.0$/m);

    const depBin = await prepareScanner(path.join(root, "dep-work"), managedEnv);
    assert.equal(realpathSync(depBin), realpathSync(osvBin));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed tools fall back strictly within RUNNER_TOOL_CACHE when runner SDK and snapshot generations differ", {
  skip: process.platform !== "linux",
}, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "reg-tool-drift-"));
  try {
    const aheadCache = path.join(root, "cache-ahead");
    const behindCache = path.join(root, "cache-behind");
    const temp = path.join(root, "temp");
    mkdirSync(temp, { recursive: true });

    const aheadBins = installManagedSuite(aheadCache, {
      zizmor: ["1.33.1", "zizmor 1.33.1"],
      trivy: ["0.78.0", "Version: 0.78.0"],
      "osv-scanner": ["2.9.0", "osv-scanner version: 2.9.0"],
    });
    installManagedSuite(behindCache, {
      zizmor: ["1.32.0", "zizmor 1.32.0"],
    });

    const snapPath = writeSnapshot(root, toolToml);
    const snapshot = loadRegistrySnapshot({ NDDEV_CI_REGISTRY_SNAPSHOT: snapPath });
    const baseEnv = {
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TEMP: temp,
      NDDEV_CI_REGISTRY_SNAPSHOT: snapPath,
      PATH: path.join(root, "empty"),
    };

    // Runner SDK ahead of the caller's locked snapshot (1.33.1 vs 1.33.0, 0.78.0 vs 0.77.0, 2.9.0 vs 2.8.0).
    const aheadEnv = { ...baseEnv, RUNNER_TOOL_CACHE: aheadCache };
    const aheadMerge = prepareMergeStopTools({ ...aheadEnv, NEW_CLONES: "true" });
    assert.equal(aheadMerge.versions.zizmor, "1.33.1");

    const ghEnv = path.join(root, "sec-drift-env");
    const aheadSec = prepareSecurityTools({ ...aheadEnv, GITHUB_ENV: ghEnv });
    assert.equal(aheadSec.versions.trivy, "0.78.0");
    assert.match(readFileSync(ghEnv, "utf8"), /^TRIVY_VERSION=0\.78\.0$/m);

    const aheadDep = await prepareScanner(path.join(root, "dep-ahead"), aheadEnv);
    assert.equal(realpathSync(aheadDep), realpathSync(aheadBins["osv-scanner"]));

    // Runner SDK on a previous generation behind the caller's snapshot (1.32.0 vs 1.33.0).
    const behindMerge = prepareMergeStopTools({ ...baseEnv, RUNNER_TOOL_CACHE: behindCache, NEW_CLONES: "true" });
    assert.equal(behindMerge.versions.zizmor, "1.32.0");

    // Exact snapshot match still wins when both versions exist in RUNNER_TOOL_CACHE.
    installToolStub(aheadCache, "zizmor", "1.33.0", "zizmor 1.33.0");
    const exactMatch = findManagedTool("zizmor", { environment: aheadEnv, snapshot });
    assert.equal(exactMatch.version, "1.33.0");
    assert.equal(exactMatch.snapshotVersions, undefined);

    // Explicit requestedVersion still fails closed when absent from RUNNER_TOOL_CACHE.
    assert.throws(() => findManagedTool("zizmor", {
      environment: { ...baseEnv, RUNNER_TOOL_CACHE: behindCache },
      snapshot,
      requestedVersion: "1.33.0",
    }), /does not provide a verified zizmor matching 1\.33\.0/);

    // Tools undeclared in the snapshot still fail closed even if present in RUNNER_TOOL_CACHE.
    installToolStub(behindCache, "undeclared-tool", "1.0.0", "1.0.0");
    assert.throws(() => findManagedTool("undeclared-tool", {
      environment: { ...baseEnv, RUNNER_TOOL_CACHE: behindCache },
      snapshot,
    }), /does not declare tool undeclared-tool/);

    // Spoofed cache folder banner still fails closed during fallback.
    const badCache = path.join(root, "cache-bad");
    installToolStub(badCache, "zizmor", "1.33.1", "zizmor 1.32.0");
    assert.throws(() => findManagedTool("zizmor", {
      environment: { ...baseEnv, RUNNER_TOOL_CACHE: badCache },
      snapshot,
    }), /does not provide a verified zizmor matching 1\.33\.0/);

    // Fallback never trusts binaries on PATH outside RUNNER_TOOL_CACHE or symlinks escaping it.
    const outsidePath = path.join(root, "outside-bin");
    mkdirSync(outsidePath, { recursive: true });
    const outsideBin = path.join(outsidePath, "zizmor");
    writeFileSync(outsideBin, "#!/bin/sh\nprintf 'zizmor 1.33.1\\n'\n", { mode: 0o755 });
    assert.throws(() => findManagedTool("zizmor", {
      environment: { ...baseEnv, RUNNER_TOOL_CACHE: path.join(root, "empty-cache"), PATH: outsidePath },
      snapshot,
      allowPathOutsideCache: true,
    }), /does not provide a verified zizmor matching 1\.33\.0/);

    const escapeCache = path.join(root, "cache-escape");
    const escapeDir = path.join(escapeCache, "zizmor", "1.33.1", process.arch);
    mkdirSync(escapeDir, { recursive: true });
    symlinkSync(outsideBin, path.join(escapeDir, "zizmor"));
    assert.throws(() => findManagedTool("zizmor", {
      environment: { ...baseEnv, RUNNER_TOOL_CACHE: escapeCache },
      snapshot,
    }), /does not provide a verified zizmor matching 1\.33\.0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
