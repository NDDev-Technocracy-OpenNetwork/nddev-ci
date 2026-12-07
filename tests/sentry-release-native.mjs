import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const action = fileURLToPath(new URL("../actions/sentry-release/run.mjs", import.meta.url));
const version = "3.8.2";
const token = "fixture-secret";
const fake = `
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.CALLS, JSON.stringify({args, cwd: process.cwd(), token: process.env.SENTRY_AUTH_TOKEN, url: process.env.SENTRY_URL, dsn: process.env.SENTRY_DSN, input: process.env["INPUT_AUTH-TOKEN"]}) + "\\n");
if (args[0] === "--version") console.log("sentry-cli " + (process.env.FAKE_VERSION || "${version}"));
else if ((process.env.FAIL || "").split(",").includes(args.slice(0, 2).join(" "))) {
  console.error(process.env.SENTRY_AUTH_TOKEN);
  process.exitCode = 1;
} else if (args[0] === "upload-proguard") {
  writeFileSync(args[args.indexOf("--write-properties") + 1], "uuid=fixture\\n");
}
`;

test("offline subprocess qualification of the Sentry release action", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "sentry-release-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const stub = path.join(root, "sentry-cli.mjs");
  const calls = path.join(root, "calls");
  const output = path.join(root, "output");
  const cache = path.join(root, "cache");
  const workspace = path.join(root, "workspace");
  const subdir = path.join(workspace, "service package");
  mkdirSync(cache);
  mkdirSync(subdir, {recursive: true});
  writeFileSync(stub, fake);
  const runner = path.join(root, "runner.mjs");
  // The same Node stub runs natively on all platforms without a command shell.
  // On POSIX also exercise the actual managed cache resolution and CLI entrypoint.
  const windows = process.platform === "win32";
  const bin = path.join(cache, "sentry-cli", version, process.arch);
  mkdirSync(bin, {recursive: true});
  const executable = path.join(bin, "sentry-cli");
  if (!windows) {
    writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${stub}" "$@"\n`, {mode: 0o700});
  }
  writeFileSync(runner, `
import { spawnSync } from "node:child_process";
import { runSentryRelease } from ${JSON.stringify(new URL("../actions/sentry-release/run.mjs", import.meta.url).href)};
process.exitCode = await runSentryRelease(process.env, {
  prepare: async () => ({binary: ${JSON.stringify(stub)}, version: "${version}"}),
  invoke: (binary, args, env, cwd) => spawnSync(process.execPath, [binary, ...args], {env, cwd, encoding: "utf8"}),
});
`);
  const registry = path.join(root, "registry.json");
  writeFileSync(registry, JSON.stringify({
    schema_version: 1, registry_commit: "a".repeat(40),
    technologies_toml: '[technologies."sentry-cli"]\nkind = "tool"\nsource = "https://github.com/getsentry/sentry-cli/releases"\nlines = [{version = "' + version + '", role = "latest"}]\n',
  }));
  const env = {
    ...process.env,
    RUNNER_ENVIRONMENT: "self-hosted", RUNNER_TEMP: root, RUNNER_TOOL_CACHE: cache,
    NDDEV_CI_REGISTRY_SNAPSHOT: registry, GITHUB_OUTPUT: output, CALLS: calls,
    INPUT_ORG: "example-org", INPUT_PROJECT: "example-project", "INPUT_AUTH-TOKEN": token,
    INPUT_RELEASE: "service@build", INPUT_URL: "https://example.com", SENTRY_DSN: "ignored",
    GITHUB_WORKSPACE: workspace, GITHUB_REPOSITORY: "example/repo", GITHUB_SHA: "a".repeat(40),
    INPUT_SOURCEMAPS: "dist with spaces", "INPUT_DEBUG-FILES": "binary",
    INPUT_PROGUARD: "mapping.txt", "INPUT_DART-SYMBOL-MAPS": "map=debug",
    INPUT_DEPLOY: "true", INPUT_ENVIRONMENT: "production",
  };
  function run(extra = {}) {
    writeFileSync(calls, "");
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [windows ? runner : action], {env: {...env, ...extra}, encoding: "utf8"});
    assert.ifError(result.error);
    const records = readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    const outputs = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
    const log = result.stdout.replace(`::add-mask::${token}\n`, "");
    assert.ok(!log.includes(token));
    assert.ok(!result.stderr.includes(token));
    for (const record of records) {
      assert.ok(!record.args.includes(token));
      assert.equal(record.input, undefined);
      assert.equal(record.dsn, undefined);
      if (record.args[0] !== "--version") {
        assert.equal(record.token, token);
        assert.equal(record.url, env.INPUT_URL);
      }
    }
    return {result, records, outputs, log};
  }
  const expected = ["releases new", "releases set-commits", "sourcemaps inject", "sourcemaps upload", "debug-files upload",
    "upload-proguard --require-one", "dart-symbol-map upload", "releases finalize", "deploys new"];
  const names = (records) => records.filter((r) => r.args[0] !== "--version").map((r) => r.args.slice(0, 2).join(" "));
  const normal = run();
  assert.equal(normal.result.status, 0, normal.log);
  assert.deepEqual(names(normal.records), expected);
  assert.deepEqual(normal.outputs, {skipped: "false", release: "service@build", version,
    created: "true", commits: "true", "debug-files": "true", sourcemaps: "true", proguard: "true",
    "proguard-uuids-path": path.join(root, "proguard-uuids.properties"), "dart-symbol-maps-uploaded": "true",
    finalized: "true", deployed: "true"});
  assert.equal(readFileSync(normal.outputs["proguard-uuids-path"], "utf8"), "uuid=fixture\n");
  const commits = normal.records.find((r) => r.args[1] === "set-commits");
  assert.deepEqual(commits.args, ["releases", "set-commits", "service@build", "--auto", "--ignore-missing"]);
  assert.equal(realpathSync(commits.cwd), realpathSync(workspace));
  const preinjected = run({"INPUT_WORKING-DIRECTORY": "service package", "INPUT_COMMIT-MODE": "local",
    "INPUT_SOURCEMAPS-NO-REWRITE": "true", INPUT_PROGUARD: "", "INPUT_DART-SYMBOL-MAPS": ""});
  assert.equal(preinjected.result.status, 0);
  assert.deepEqual(names(preinjected.records), expected.filter((name) =>
    !["sourcemaps inject", "upload-proguard --require-one", "dart-symbol-map upload"].includes(name)));
  const upload = preinjected.records.find((r) => r.args[0] === "sourcemaps");
  assert.ok(upload.args.includes("--no-rewrite"));
  for (const record of preinjected.records.filter((r) => r.args[0] !== "--version"))
    assert.equal(realpathSync(record.cwd), realpathSync(subdir));
  assert.equal(preinjected.outputs["proguard-uuids-path"], "");
  assert.equal(preinjected.outputs["dart-symbol-maps-uploaded"], "false");
  const partial = run({FAIL: "dart-symbol-map upload,upload-proguard --require-one", INPUT_REQUIRED: "false"});
  assert.equal(partial.result.status, 0);
  assert.equal(partial.outputs["proguard-uuids-path"], "");
  assert.equal(partial.outputs["dart-symbol-maps-uploaded"], "false");
  assert.equal(partial.outputs.finalized, "false");
  const existing = run({FAIL: "releases new"});
  assert.equal(existing.result.status, 0);
  assert.equal(existing.outputs.created, "false");
  assert.deepEqual(names(existing.records), [expected[0], "releases info", ...expected.slice(1)]);
  const optional = run({FAIL: "releases set-commits", INPUT_REQUIRED: "false"});
  assert.equal(optional.result.status, 0);
  assert.match(optional.log, /::warning::Sentry commits operation failed/);
  assert.equal(optional.outputs.commits, "false");
  assert.equal(optional.outputs.finalized, "true");
  const failed = run({FAIL: "releases set-commits"});
  assert.equal(failed.result.status, 1);
  assert.deepEqual(names(failed.records), expected.slice(0, 2));
  const wrong = run({FAKE_VERSION: "9.9.9"});
  assert.equal(wrong.result.status, 1);
  assert.deepEqual(names(wrong.records), []);
  for (const extra of [{INPUT_ENABLED: "false"}, {"INPUT_AUTH-TOKEN": ""}, {INPUT_ORG: ""}, {INPUT_PROJECT: ""}, {INPUT_RELEASE: ""}]) {
    const skipped = run({...extra, NDDEV_CI_REGISTRY_SNAPSHOT: "invalid"});
    assert.equal(skipped.result.status, 0);
    assert.equal(skipped.outputs.skipped, "true");
    assert.equal(skipped.outputs["proguard-uuids-path"], "");
    assert.equal(skipped.outputs["dart-symbol-maps-uploaded"], "false");
    assert.deepEqual(skipped.records, []);
    assert.match(skipped.log, /^::notice::[^\n]+\n$/);
  }
});
