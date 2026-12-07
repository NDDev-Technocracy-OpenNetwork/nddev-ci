import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  executeReleasePlan, releaseEnvironment, releaseGate, releasePlan,
} from "../lib/sentry-release.mjs";
import { releaseToolSelection } from "../actions/sentry-release/run.mjs";
import { githubReleaseAsset, loadRegistrySource } from "../lib/registry-resolve.mjs";

const identity = {
  INPUT_ORG: "example-org",
  INPUT_PROJECT: "example-project",
  "INPUT_AUTH-TOKEN": "fixture-secret",
  INPUT_RELEASE: "service@build",
  GITHUB_REPOSITORY: "example/repository",
  GITHUB_SHA: "a".repeat(40),
};
const fixture = { ...identity, "INPUT_COMMIT-MODE": "none" };
const plan = (inputs = {}) => releasePlan({ ...fixture, ...inputs });
const args = (steps) => steps.flatMap((step) => [...(step.before ? [step.before] : []), step.args]);

test("disabled and missing identity combinations are no-op before any validation", () => {
  const keys = ["INPUT_ORG", "INPUT_PROJECT", "INPUT_RELEASE", "INPUT_AUTH-TOKEN"];
  for (const enabled of ["", "true", "false"]) {
    for (let mask = 0; mask < 16; mask++) {
      const env = { ...identity, INPUT_ENABLED: enabled, "INPUT_COMMIT-MODE": "invalid" };
      for (const [index, key] of keys.entries()) if (mask & (1 << index)) env[key] = " ";
      if (enabled === "false" || mask) {
        assert.match(releaseGate(env), enabled === "false" ? /disabled/ : /incomplete/);
        assert.deepEqual(releasePlan(env), []);
      } else {
        assert.equal(releaseGate(env), "");
        assert.throws(() => releasePlan(env), /commit-mode/);
      }
    }
  }
});

test("commit modes use exact argv vectors", () => {
  const commits = ["releases", "set-commits", identity.INPUT_RELEASE];
  const cases = [
    ["", {}, [...commits, "--auto", "--ignore-missing"]],
    ["commit", {}, [...commits, "--commit", `example/repository@${identity.GITHUB_SHA}`]],
    ["commit", {"INPUT_COMMIT-REPOSITORY": "other/repo", "INPUT_COMMIT-SHA": "ref"}, [...commits, "--commit", "other/repo@ref"]],
    ["auto", {}, [...commits, "--auto", "--ignore-missing"]],
    ["local", {}, [...commits, "--local"]],
    ["local", {"INPUT_INITIAL-DEPTH": "20"}, [...commits, "--local", "--initial-depth", "20"]],
    ["none", {}, undefined],
  ];
  for (const [mode, extra, expected] of cases)
    assert.deepEqual(plan({"INPUT_COMMIT-MODE": mode, ...extra}).find((step) => step.name === "commits")?.args, expected);
});

test("native symbols, sourcemaps, Android and Dart exact argument vectors", () => {
  const temp = path.resolve("runner temporary");
  const steps = plan({
    INPUT_DIST: "42",
    INPUT_ENVIRONMENT: "production",
    INPUT_SOURCEMAPS: "dist/site\r\n dist/other site\n",
    "INPUT_SOURCEMAPS-URL-PREFIX": "~/",
    "INPUT_DEBUG-FILES": "target/release\narchive/App.dSYM\nlib/app.so",
    INPUT_PROGUARD: "mapping.txt\nother mapping.txt",
    "INPUT_DART-SYMBOL-MAPS": "map one.json=app one.symbols\nmap2.json=app2.symbols",
    INPUT_DEPLOY: "true",
    "INPUT_DEPLOY-NAME": "build 42",
    "INPUT_DEPLOY-URL": "https://example.com",
    RUNNER_TEMP: temp,
  });
  assert.deepEqual(args(steps), [
    ["releases", "new", identity.INPUT_RELEASE],
    ["sourcemaps", "inject", "dist/site", "dist/other site"],
    ["sourcemaps", "upload", "--release", identity.INPUT_RELEASE, "--dist", "42", "--url-prefix", "~/", "--validate", "--wait", "dist/site", "dist/other site"],
    ["debug-files", "upload", "--include-sources", "--wait-for", "600", "target/release", "archive/App.dSYM", "lib/app.so"],
    ["upload-proguard", "--require-one", "--write-properties", path.join(temp, "proguard-uuids.properties"), "mapping.txt", "other mapping.txt"],
    ["dart-symbol-map", "upload", "map one.json", "app one.symbols"],
    ["dart-symbol-map", "upload", "map2.json", "app2.symbols"],
    ["releases", "finalize", identity.INPUT_RELEASE],
    ["deploys", "new", "-r", identity.INPUT_RELEASE, "-e", "production", "-n", "build 42", "-u", "https://example.com"],
  ]);
  assert.deepEqual(steps[0].fallback, ["releases", "info", identity.INPUT_RELEASE]);
  assert.ok(!JSON.stringify(steps).includes(identity["INPUT_AUTH-TOKEN"]));
});

test("optional arguments and release operations can be omitted", () => {
  const inputs = {"INPUT_CREATE-RELEASE": "false", INPUT_FINALIZE: "false", INPUT_SOURCEMAPS: "dist", "INPUT_DEBUG-FILES": "binary", "INPUT_INCLUDE-SOURCES": "false", "INPUT_WAIT-FOR": "15"};
  const expected = [
    ["sourcemaps", "inject", "dist"],
    ["sourcemaps", "upload", "--release", identity.INPUT_RELEASE, "--validate", "--wait", "dist"],
    ["debug-files", "upload", "--wait-for", "15", "binary"],
  ];
  assert.deepEqual(args(plan(inputs)), expected);
  expected[1].splice(4, 0, "--dist", "override");
  assert.deepEqual(args(plan({...inputs, INPUT_DIST: "default", "INPUT_SOURCEMAPS-DIST": "override"})), expected);
  assert.deepEqual(args(plan({...inputs, "INPUT_SOURCEMAPS-NO-REWRITE": "true"})), [
    ["sourcemaps", "upload", "--release", identity.INPUT_RELEASE, "--no-rewrite", "--validate", "--wait", "dist"],
    expected[2],
  ]);
  assert.throws(() => plan({INPUT_DEPLOY: "true"}), /environment/);
  assert.throws(() => plan({"INPUT_DART-SYMBOL-MAPS": "missing separator"}), /pairs/);
  assert.throws(() => plan({"INPUT_DEBUG-FILES": "--help"}), /argument/);
  assert.throws(() => plan({"INPUT_DEBUG-FILES": "binary", "INPUT_WAIT-FOR": "0"}), /positive integers/);
});

test("Sentry credentials and identity only flow through explicit child environment", () => {
  const env = releaseEnvironment({ ...identity, INPUT_URL: "https://example.com", SENTRY_DSN: "unused", SENTRY_URL: "ignored", SENTRY_AUTH_TOKEN: "ignored", PATH: "/bin" });
  assert.deepEqual(env, {
    PATH: "/bin", GITHUB_REPOSITORY: identity.GITHUB_REPOSITORY, GITHUB_SHA: identity.GITHUB_SHA,
    SENTRY_AUTH_TOKEN: identity["INPUT_AUTH-TOKEN"], SENTRY_ORG: identity.INPUT_ORG, SENTRY_PROJECT: identity.INPUT_PROJECT,
    SENTRY_URL: "https://example.com", SENTRY_DISABLE_UPDATE_CHECK: "1", SENTRY_LOG_LEVEL: "error",
  });
  assert.equal(releaseEnvironment({...identity, SENTRY_URL: "ignored"}).SENTRY_URL, undefined);
});

test("existing releases continue; optional failures warn without claiming success", () => {
  const steps = releasePlan({...identity, "INPUT_DEBUG-FILES": "binary", INPUT_DEPLOY: "true", INPUT_ENVIRONMENT: "production"});
  const calls = [], warnings = [], outputs = {};
  const invoke = (argv) => {
    calls.push(argv);
    return !["new", "set-commits", "upload"].includes(argv[1]);
  };
  executeReleasePlan(steps, {invoke, required: false, warn: (message) => warnings.push(message), outputs});
  assert.deepEqual(calls.map((a) => a[1]), ["new", "info", "set-commits", "upload"]);
  assert.deepEqual(outputs, {commits: "false", "debug-files": "false"});
  assert.equal(warnings.length, 2);
  assert.throws(() => executeReleasePlan(steps, {invoke, outputs: {}}), /commits operation failed/);
  assert.throws(() => executeReleasePlan(steps, {invoke: () => false, outputs: {}}), /created operation failed/);
});

test("Dart output reflects every pair and Proguard output reports only a successful path", () => {
  const temp = path.resolve("runner temporary");
  const steps = plan({
    "INPUT_CREATE-RELEASE": "false", INPUT_PROGUARD: "mapping.txt",
    "INPUT_DART-SYMBOL-MAPS": "one=one.debug\ntwo=two.debug\nthree=three.debug",
    RUNNER_TEMP: temp,
  });
  const outputs = {};
  const calls = [];
  executeReleasePlan(steps, {
    invoke: (argv) => { calls.push(argv); return argv[2] !== "two"; },
    required: false, outputs,
  });
  assert.equal(outputs["proguard-uuids-path"], path.join(temp, "proguard-uuids.properties"));
  assert.equal(outputs["dart-symbol-maps-uploaded"], "false");
  assert.equal(outputs.finalized, undefined);
  assert.equal(calls.length, 4);
  const success = {};
  executeReleasePlan(steps, {invoke: () => true, outputs: success});
  assert.equal(success["dart-symbol-maps-uploaded"], "true");
  assert.equal(success.finalized, "true");
  const failed = {};
  executeReleasePlan(steps, {invoke: (argv) => argv[0] !== "upload-proguard", required: false, outputs: failed});
  assert.equal(failed.proguard, "false");
  assert.equal(failed["proguard-uuids-path"], undefined);
  assert.equal(failed["dart-symbol-maps-uploaded"], "true");
});

test("bare release tags and cross-platform assets are derived from exact tool pins", () => {
  const sha256 = "a".repeat(64);
  const caller = {version: "3.8.2", sha256: { x64: sha256, arm64: sha256 }};
  for (const [platform, arch, asset] of [
    ["linux", "x64", "sentry-cli-Linux-x86_64"],
    ["linux", "arm64", "sentry-cli-Linux-aarch64"],
    ["darwin", "x64", "sentry-cli-Darwin-x86_64"],
    ["darwin", "arm64", "sentry-cli-Darwin-arm64"],
    ["win32", "x64", "sentry-cli-Windows-x86_64.exe"],
  ]) {
    const pin = releaseToolSelection({technologies: {}}, caller, platform, arch);
    assert.equal(pin.asset, asset);
    assert.equal(githubReleaseAsset(pin, pin.version).tag, caller.version);
    assert.equal(pin.sha256, sha256);
  }
  const source = "https://github.com/getsentry/sentry-cli/releases";
  const snapshot = {technologies: {"sentry-cli": {kind: "tool", source,
    lines: [{version: caller.version, role: "latest"}],
    digests: {[caller.version]: {"linux-x64": {asset: "sentry-cli-Linux-x86_64", sha256, id: 123, size: 456}}},
  }}};
  const pin = releaseToolSelection(snapshot, undefined, "linux", "x64");
  assert.deepEqual(githubReleaseAsset(pin, pin.version), {
    repository: "getsentry/sentry-cli", tag: caller.version, name: pin.asset, sha256, size: 456, asset: 123,
  });
  assert.throws(() => releaseToolSelection(snapshot, {...caller, version: "9.9.9"}, "linux", "x64"), /outside/);
  assert.throws(() => releaseToolSelection(snapshot, caller, "win32", "arm64"), /runner/);
});

test("Sentry CLI resolves all supported hosted platforms without caller pins", () => {
  const snapshot = loadRegistrySource({ RUNNER_ENVIRONMENT: "github-hosted" });
  const entry = snapshot.technologies["sentry-cli"];
  const version = entry.lines.find(({ role }) => role === "latest").version;
  for (const [platform, arch, asset] of [
    ["linux", "x64", "sentry-cli-Linux-x86_64"],
    ["linux", "arm64", "sentry-cli-Linux-aarch64"],
    ["darwin", "x64", "sentry-cli-Darwin-x86_64"],
    ["darwin", "arm64", "sentry-cli-Darwin-arm64"],
    ["win32", "x64", "sentry-cli-Windows-x86_64.exe"],
  ]) {
    const pin = releaseToolSelection(snapshot, undefined, platform, arch);
    const spec = entry.digests[version][`${platform}-${arch}`];
    assert.equal(pin.version, version);
    assert.equal(pin.repository, "getsentry/sentry-cli");
    assert.equal(pin.asset, asset);
    assert.equal(pin.sha256, spec.sha256);
    assert.match(pin.sha256, /^[a-f0-9]{64}$/);
    assert.equal(githubReleaseAsset(pin, pin.version).tag, version);
  }
  assert.throws(() => releaseToolSelection(snapshot, undefined, "win32", "arm64"), /no win32-arm64 digest/);
});
