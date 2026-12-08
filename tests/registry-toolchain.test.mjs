import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { main as hostedSdkMain, resolveSelectionEnvironment } from "../actions/hosted-sdk/run.mjs";
import { prepareFrontend } from "../actions/recipe/run.mjs";
import {
  checkToolchain,
  loadRegistrySnapshot,
  resolveAction,
  resolveImage,
  resolveTool,
  resolveToolDigest,
  resolveToolchain,
} from "../lib/registry-resolve.mjs";

function writeSnapshot(dir, toml, commit = "a".repeat(40)) {
  const file = path.join(dir, "registry.json");
  writeFileSync(file, JSON.stringify({
    schema_version: 1,
    registry_commit: commit,
    technologies_toml: toml,
  }));
  return file;
}

const sampleToml = `
[technologies.node]
kind = "toolchain"
lines = [{ version = "26.14.0", role = "latest" }]

[technologies.rust]
kind = "toolchain"
lines = [{ version = "1.100.1", role = "latest" }]

[technologies.jdk]
kind = "toolchain"
lines = [
  { version = "27.0.1.1", role = "latest" },
  { version = "25.0.5.1", role = "compat" },
]

[technologies."flutter+dart"]
kind = "toolchain"
lines = [{ version = "3.50.1", role = "latest" }]

[technologies.dotnet]
kind = "toolchain"
lines = [{ version = "11.0.100", role = "latest" }]

[technologies.ruby]
kind = "toolchain"
lines = [{ version = "4.0.10", role = "latest" }]

[technologies.android-cmdline-tools]
kind = "toolchain"
lines = [{ version = "23.0", role = "latest" }]

[technologies.android-platform-tools]
kind = "toolchain"
lines = [{ version = "37.0.3", role = "latest" }]

[technologies.android-build-tools]
kind = "toolchain"
lines = [{ version = "37.0.0", role = "latest" }]

[technologies.android-platform]
kind = "toolchain"
lines = [{ version = "37.0", role = "held" }]

[technologies.android-ndk]
kind = "toolchain"
lines = [
  { version = "30.0.16248370", role = "latest" },
  { version = "28.2.13676358", role = "compat" },
]

[technologies.android-cmake]
kind = "toolchain"
lines = [
  { version = "4.1.2", role = "latest" },
  { version = "3.22.1", role = "compat" },
]

[technologies.just]
kind = "toolchain"
lines = [
  { version = "1.60.0", role = "latest" },
  { version = "1.59.0", role = "compat" },
]
`;

test("toolchain kind resolves latest and validates explicit versions against registry snapshot", () => {
  const root = mkdtempSync(path.join(tmpdir(), "reg-toolchain-"));
  try {
    const snapshotPath = writeSnapshot(root, sampleToml);
    const snapshot = loadRegistrySnapshot({ NDDEV_CI_REGISTRY_SNAPSHOT: snapshotPath });

    assert.equal(resolveToolchain(snapshot, "node").version, "26.14.0");
    assert.equal(resolveToolchain(snapshot, "rust").version, "1.100.1");
    assert.equal(resolveToolchain(snapshot, "java").version, "27.0.1.1");
    assert.equal(resolveToolchain(snapshot, "java", "25.0.5.1+2").version, "25.0.5.1+2");
    assert.equal(resolveToolchain(snapshot, "flutter").version, "3.50.1");
    assert.equal(resolveToolchain(snapshot, "dotnet").version, "11.0.100");
    assert.equal(resolveToolchain(snapshot, "ruby").version, "4.0.10");
    assert.equal(checkToolchain(snapshot, "just", "1.59.0").version, "1.59.0");
    assert.equal(resolveToolchain(snapshot, "just").version, "1.60.0");

    assert.throws(() => resolveToolchain(snapshot, "node", "24.0.0"), /outside the snapshot/);
    assert.throws(() => resolveToolchain(snapshot, "java", "21.0.1"), /outside the snapshot/);
    assert.throws(() => resolveToolchain(snapshot, "dotnet", "9.0.100"), /outside the snapshot/);
    assert.throws(() => resolveToolchain(snapshot, "ruby", "3.4.1"), /outside the snapshot/);
    assert.throws(() => resolveToolchain(snapshot, "missing"), /does not declare toolchain/);

    // actions/hosted-sdk resolves SDK_TOOLCHAINS from snapshot and validates explicit selections.
    const resolved = resolveSelectionEnvironment({
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_TOOLCHAINS: "node,rust,dotnet,ruby",
      NDDEV_CI_REGISTRY_SNAPSHOT: snapshotPath,
    });
    assert.deepEqual(resolved.selected, { node: "26.14.0", rust: "1.100.1", dotnet: "11.0.100", ruby: "4.0.10" });

    assert.throws(() => resolveSelectionEnvironment({
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_TOOLCHAINS: "node",
    }), /requires NDDEV_CI_REGISTRY_SNAPSHOT/);

    assert.throws(() => resolveSelectionEnvironment({
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_NODE_VERSION: "24.0.0",
      NDDEV_CI_REGISTRY_SNAPSHOT: snapshotPath,
    }), /outside the snapshot/);

    const out = path.join(root, "validate.out");
    hostedSdkMain("validate", {
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_TOOLCHAINS: "node,rust,dotnet,ruby",
      NDDEV_CI_REGISTRY_SNAPSHOT: snapshotPath,
      GITHUB_OUTPUT: out,
    });
    const outText = readFileSync(out, "utf8");
    assert.match(outText, /^node-version=26\.14\.0$/m);
    assert.match(outText, /^rust-version=1\.100\.1$/m);
    assert.match(outText, /^dotnet-version=11\.0\.100$/m);
    assert.match(outText, /^ruby-version=4\.0\.10$/m);

    // Android SDK resolves from snapshot via toolchains: android or android-sdk bare names,
    // honoring explicit compat overrides and rejecting out-of-snapshot lines.
    const androidResolved = resolveSelectionEnvironment({
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_TOOLCHAINS: "java,android,android-ndk",
      SDK_ANDROID_SDK: "ndk@28.2.13676358",
      NDDEV_CI_REGISTRY_SNAPSHOT: snapshotPath,
    });
    assert.equal(androidResolved.selected.java, "27.0.1.1");
    assert.deepEqual(androidResolved.android.versions, {
      ndk: "28.2.13676358",
      "cmdline-tools": "23.0",
      "platform-tools": "37.0.3",
      "build-tools": "37.0.0",
      platform: "37.0",
    });
    assert.throws(() => resolveSelectionEnvironment({
      SDK_RUNNER_ENVIRONMENT: "self-hosted",
      SDK_ANDROID_SDK: "build-tools@35.0.0",
      NDDEV_CI_REGISTRY_SNAPSHOT: snapshotPath,
    }), /outside the snapshot/);

    if (process.platform === "darwin" || process.arch === "x64") {
      const androidOut = path.join(root, "validate-android.out");
      hostedSdkMain("validate", {
        SDK_RUNNER_ENVIRONMENT: "self-hosted",
        SDK_ANDROID_SDK: "cmdline-tools,platform-tools,build-tools,platform,cmake",
        NDDEV_CI_REGISTRY_SNAPSHOT: snapshotPath,
        GITHUB_OUTPUT: androidOut,
      });
      const androidOutText = readFileSync(androidOut, "utf8");
      assert.match(
        androidOutText,
        /^android-sdk=cmdline-tools@23\.0,platform-tools@37\.0\.3,build-tools@37\.0\.0,platform@37\.0,cmake@4\.1\.2$/m,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed just frontend selects the snapshot version from RUNNER_TOOL_CACHE without hardcoded pins", {
  skip: process.platform === "win32",
}, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "reg-just-"));
  try {
    const cache = path.join(root, "tool-cache");
    const installJust = (version) => {
      const dir = path.join(cache, "just", version, process.arch);
      mkdirSync(dir, { recursive: true });
      const bin = path.join(dir, "just");
      writeFileSync(bin, `#!/bin/sh\nprintf 'just ${version}\\n'\n`, { mode: 0o755 });
      return bin;
    };
    const v59 = installJust("1.59.0");
    const v60 = installJust("1.60.0");

    const snap = writeSnapshot(root, sampleToml);
    const out = path.join(root, "out");
    const ghPath = path.join(root, "gh-path");
    const chosen = await prepareFrontend({
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TOOL_CACHE: cache,
      NDDEV_CI_REGISTRY_SNAPSHOT: snap,
      PATH: path.join(root, "empty"),
      GITHUB_OUTPUT: out,
      GITHUB_PATH: ghPath,
    });
    const v60Real = realpathSync(v60);
    assert.equal(chosen, v60Real);
    assert.equal(readFileSync(out, "utf8").trim(), "just-version=1.60.0");
    assert.equal(readFileSync(ghPath, "utf8").trim(), path.dirname(v60Real));

    const withoutSnapshot = {
      RUNNER_ENVIRONMENT: "self-hosted",
      INPUT_MANAGED: "true",
      RUNNER_TOOL_CACHE: cache,
      PATH: path.join(root, "empty"),
    };
    assert.equal(await prepareFrontend(withoutSnapshot), v60Real);
    assert.equal(await prepareFrontend({...withoutSnapshot, "INPUT_JUST-VERSION": "1.59.0"}), realpathSync(v59));

    // Requesting a version outside the snapshot fails cleanly.
    await assert.rejects(() => prepareFrontend({
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TOOL_CACHE: cache,
      NDDEV_CI_REGISTRY_SNAPSHOT: snap,
      "INPUT_JUST-VERSION": "1.50.0",
      PATH: path.dirname(v59),
    }), /outside the snapshot/);

    const driftCache = path.join(root, "drift-cache");
    const driftDir = path.join(driftCache, "just", "1.61.0", process.arch);
    mkdirSync(driftDir, { recursive: true });
    writeFileSync(path.join(driftDir, "just"), "#!/bin/sh\nprintf 'just 1.61.0\n'\n", { mode: 0o755 });

    await assert.rejects(() => prepareFrontend({
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TOOL_CACHE: driftCache,
      NDDEV_CI_REGISTRY_SNAPSHOT: snap,
      PATH: path.join(root, "empty"),
    }), /does not provide a verified just matching 1\.60\.0/);

    await assert.rejects(() => prepareFrontend({
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TOOL_CACHE: driftCache,
      NDDEV_CI_REGISTRY_SNAPSHOT: snap,
      "INPUT_JUST-VERSION": "1.60.0",
      PATH: path.join(root, "empty"),
    }), /does not provide a verified just matching 1\.60\.0/);

    await assert.rejects(() => prepareFrontend({
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_TOOL_CACHE: path.join(root, "empty-cache"),
      NDDEV_CI_REGISTRY_SNAPSHOT: snap,
      PATH: driftDir,
    }), /does not provide a verified just matching 1\.60\.0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the previous line resolves by exact version with one notice per technology", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = [
    {version: "3.0.0", role: "latest", commit: "c".repeat(40)},
    {version: "2.0.0", role: "previous", commit: "b".repeat(40)},
    {version: "1.5.0", role: "compat", commit: "a".repeat(40)},
  ];
  const snapshot = {technologies: {
    "fixture-sdk": {kind: "toolchain", lines},
    "fixture-tool": {kind: "tool", lines, digests: {
      "2.0.0": {"linux-x64": {asset: "tool.tar.gz", sha256: "7".repeat(64)}},
    }},
    "fixture-image": {kind: "image", lines},
    "example/action": {kind: "action", lines},
  }};
  for (const [name, resolve] of [
    ["fixture-sdk", resolveToolchain], ["fixture-tool", resolveTool],
    ["fixture-image", resolveImage], ["example/action", resolveAction],
  ]) {
    assert.equal(resolve(snapshot, name).version, "3.0.0");
    assert.equal(resolve(snapshot, name, "1.5.0").version, "1.5.0");
    assert.equal(resolve(snapshot, name, "2.0.0").version, "2.0.0");
    assert.equal(resolve(snapshot, name, "2.0.0").version, "2.0.0");
    assert.throws(() => resolve(snapshot, name, "1.0.0"), /outside the snapshot/);
  }
  assert.equal(resolveAction(snapshot, "example/action", "b".repeat(40)).version, "2.0.0");
  assert.equal(resolveToolDigest(snapshot, "fixture-tool", {version: "2.0.0", target: "linux-x64"}).sha256,
    "7".repeat(64));
  assert.deepEqual(log.mock.calls.map(({arguments: [message]}) => message),
    ["fixture-sdk", "fixture-tool", "fixture-image", "example/action"].map((name) =>
      `::notice::Technology ${name}@2.0.0 is on the previous accepted line (current is 3.0.0).`));
  snapshot.technologies["fixture-sdk"].lines = [...lines, {version: "1.0.0", role: "previous"}];
  assert.throws(() => resolveToolchain(snapshot, "fixture-sdk"), /at most one distinct previous line/);
});
