import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {runInNewContext} from "node:vm";
import {admit, buildCache, buildCacheStats, cacheExportStatus, initialize, produce, requireStore} from "../lib/images.mjs";

const plan = () => ({schema: 1, output: "dist/images", images: [
  {name: "application", dockerfile: "Dockerfile", context: ".", platform: "linux/amd64", public_build_args: {}},
]});
test("one complete image plan accepts literal public inputs, never arbitrary build operations", () => {
  const value = plan();
  value.images[0].public_build_args.PUBLIC_LABEL = "$(touch marker); literal value";
  value.images[0].ssh_mount = "dependency-read";
  assert.equal(admit(value), value);
  for (const change of [
    (p) => p.images.push({...p.images[0]}),
    (p) => p.images[0].flags = ["--push"],
    (p) => p.images[0].platform = "linux/amd64,linux/arm64",
    (p) => p.images[0].context = "../outside",
    (p) => p.output = "/outside",
    (p) => p.images[0].public_build_args.PUBLIC_LABEL = "first\nINJECTED=value",
    (p) => p.images[0].public_build_config_digest = "sha256:wrong",
    (p) => p.images[0].ssh_mount = ["one", "two"],
    (p) => p.images[0].ssh_mount = null,
    (p) => p.images[0].ssh_mount = "dependency-read=/tmp/key",
    (p) => p.images[0].ssh_mount = "dependency-read,other",
    (p) => Object.assign(p.images[0], {ssh_mount: "dependency-read", public_build_args: {BUILDKIT_INLINE_CACHE: "1"}}),
    (p) => p.images = [],
  ]) {
    const invalid = plan(); change(invalid);
    assert.throws(() => admit(invalid));
  }
});

test("fresh batches refuse unconfigured SSH mounts before creating output, with safe diagnostics", async () => {
  const root = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "image-ssh-"));
  try {
    const workspace = path.join(root, "source"), temporary = path.join(root, "temporary");
    mkdirSync(workspace); mkdirSync(temporary);
    const dockerfile = path.join(workspace, "Dockerfile");
    writeFileSync(dockerfile, "FROM scratch\n");
    const git = (...args) => execFileSync("git", args, {cwd: workspace, encoding: "utf8"});
    git("init", "-q");
    git("add", "Dockerfile");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "test: qualify image inputs");
    const env = {RUNNER_TEMP: temporary, GITHUB_WORKSPACE: workspace, GITHUB_REPOSITORY: "example/fixture",
      GITHUB_SHA: git("rev-parse", "HEAD").trim(), GITHUB_RUN_ID: "403", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "image",
      PATH: process.env.PATH, SSH_AUTH_SOCK: path.join(root, "ambient-agent.sock")};
    initialize(env);
    const batch = plan();
    batch.images.push({...batch.images[0], name: "worker", ssh_mount: "dependency-read"});
    for (const sockets of [undefined, "{malformed", "[]", "{}", JSON.stringify({"dependency-read": dockerfile}),
      JSON.stringify({"dependency-read": path.join(root, "missing.sock")}), '{"dependency-read":"relative.sock"}']) {
      await assert.rejects(produce(batch, {...env, NDDEV_CI_IMAGE_SSH_SOCKETS: sockets}),
        {message: "Image worker requires SSH mount dependency-read, but the job did not configure a usable agent socket for it."});
      assert.throws(() => readFileSync(path.join(workspace, batch.output, "images.json")), {code: "ENOENT"});
    }
    await assert.rejects(produce(batch, {...env, NDDEV_CI_IMAGE_BUILD_ARGV: '["--build-arg","BUILDKIT_INLINE_CACHE=1"]'}),
      /cannot set inline cache/);
    batch.images[1].ssh_mount = "constructor";
    await assert.rejects(produce(batch, env), /Image worker requires SSH mount constructor/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
test("prepared state replays only within its exact job and refuses linked state directories", () => {
  const root = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "image-state-"));
  try {
    const workspace = path.join(root, "workspace"), temp = path.join(root, "temp");
    mkdirSync(workspace); mkdirSync(temp);
    const env = {RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace, GITHUB_REPOSITORY: "example/fixture",
      GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "258", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "image",
      IMAGE_BUILD_NETWORK: "host", IMAGE_BUILD_ARGUMENTS: "NPM_CONFIG_REGISTRY=http://127.0.0.1:1234/npm/"};
    const first = initialize(env);
    assert.equal(initialize(env), first);
    assert.match(first, /NDDEV_CI_IMAGE_OWNER=[a-f0-9-]{36}/);
    assert.match(first, /--network","host","--allow","network.host"/);
    for (const change of [{GITHUB_RUN_ATTEMPT: "2"}, {GITHUB_SHA: "b".repeat(40)}, {GITHUB_JOB: "other"},
      {DOCKER_HOST: "unix:///unrelated.sock"}, {BUILDX_CONFIG: "/unrelated"}])
      assert.throws(() => initialize({...env, ...change}), /another job/);
    assert.throws(() => initialize({...env, IMAGE_BUILD_NETWORK: "external"}), /network/);
    rmSync(path.join(temp, "nddev-ci"), {recursive: true});
    symlinkSync(workspace, path.join(temp, "nddev-ci"));
    assert.throws(() => initialize(env), /symlink/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});
test("completion always cleans the fixed library entry after upload and records cleanup failure as library failure", () => {
  const source = readFileSync(new URL("../actions/complete/action.yml", import.meta.url), "utf8");
  assert.ok(source.indexOf("id: artifact") < source.indexOf("id: images-cleanup"));
  assert.match(source, /id: images-cleanup\n\s+if: always\(\)/);
  assert.match(source, /IMAGE_PRODUCER_ENTRY: .+github.action_path.+\/\.\.\/\.\.\/lib\/images.mjs/);
  const expression = (key) => source.split("\n").find((line) => line.trimStart().startsWith(key + ": $")).
    split(": $")[1].slice(2, -3).replace(/steps\.([a-z]+-[a-z-]+)/g, 'steps["$1"]').
    replace(/inputs\.project-outcome/g, 'inputs["project-outcome"]');
  const evaluate = (key, overrides = {}) => runInNewContext(expression(key), {
    inputs: {status: "success", "project-outcome": "success"},
    steps: {artifact: {outcome: "success"}, "artifact-oci": {outcome: "success"}, reports: {outcome: "success"},
      "reports-kept": {outcome: "success"}, "images-cleanup": {outcome: "success"}, ...overrides},
  });
  assert.equal(evaluate("status"), "success");
  assert.equal(evaluate("status", {"images-cleanup": {outcome: "failure"}}), "failure");
  assert.equal(evaluate("failure-layer", {"images-cleanup": {outcome: "failure"}}), "library");
  assert.equal(evaluate("status", {"artifact-oci": {outcome: "failure"}}), "failure");
  assert.equal(evaluate("failure-layer", {"artifact-oci": {outcome: "failure"}}), "library");
});

test("SSH builder cleanup handles scoped Docker volume responses", {skip: process.platform === "win32"}, (t) => {
  const root = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "image-cleanup-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const volumes = path.join(root, "volumes");
  mkdirSync(volumes);
  const entry = fileURLToPath(new URL("../lib/images.mjs", import.meta.url));
  const env = {RUNNER_TEMP: root, GITHUB_WORKSPACE: root, GITHUB_REPOSITORY: "example/fixture",
    GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "406", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "image",
    PATH: root + path.delimiter + process.env.PATH};
  const run = (...args) => execFileSync(process.execPath, [entry, ...args], {env, encoding: "utf8", stdio: "pipe"}).trim();
  run("initialize");
  const builder = run("ssh-builder", "fixture-read");
  const volume = `buildx_buildkit_${builder}0_state`;
  const owned = path.join(volumes, volume), foreign = path.join(volumes, "foreign_state");
  writeFileSync(path.join(root, "builder"), builder);
  writeFileSync(owned, "owned");
  writeFileSync(foreign, "foreign");
  writeFileSync(path.join(root, "docker"), `#!/bin/sh
set -eu
cd "$RUNNER_TEMP"
case "$1 $2" in
  'buildx inspect')
    if [ -f builder ] && [ "$(cat builder)" = "$4" ]; then
      printf 'Name: %s\\nDriver: docker-container\\nName: %s0\\n' "$4" "$4"
    else
      printf 'ERROR: no builder "%s" found\\n' "$4" >&2
      exit 1
    fi ;;
  'buildx rm')
    [ "$(cat builder)" = "$5" ]
    rm builder "volumes/buildx_buildkit_${5}0_state" ;;
  'container inspect')
    printf 'Error response from daemon: No such container: %s\\n' "$4" >&2
    exit 1 ;;
  'volume inspect')
    if [ ! -f "volumes/$4" ]; then
      printf 'Error response from daemon: get %s: no such volume\\n' "$4" >&2
      exit 1
    fi
    printf '[{"Name":"%s"}]\\n' "$4" ;;
  'volume rm')
    if [ ! -f "volumes/$4" ] || [ "$(cat "volumes/$4")" != owned ]; then
      printf 'Error response from daemon: This Docker resource does not belong to the current job\\n' >&2
      exit 1
    fi
    rm "volumes/$4" ;;
  'ps -aq'|'image ls') ;;
  *) exit 2 ;;
esac
`, {mode: 0o700});

  run("cleanup");
  assert.equal(existsSync(owned), false, "Buildx removed the state volume");
  run("cleanup");
  writeFileSync(owned, "owned");
  run("cleanup");
  assert.equal(existsSync(owned), false, "cleanup removed the remaining state volume");
  assert.equal(readFileSync(foreign, "utf8"), "foreign");
  writeFileSync(owned, "foreign");
  assert.throws(() => run("cleanup"), /SSH builder cleanup failed/);
  assert.equal(readFileSync(owned, "utf8"), "foreign", "the scoped runner refused deletion");
});

test("only the declared containerd store satisfies image production", () => {
  assert.doesNotThrow(() => requireStore([["driver-type", "io.containerd.snapshotter.v1"]]));
  for (const info of [[], [["Backing Filesystem", "extfs"]], null, {driver: "containerd"}])
    assert.throws(() => requireStore(info), /execution profile/);
});

test("shared manifests follow the repository, image, platform, target and ref across runners", () => {
  assert.equal(buildCache(plan().images[0], {}), null);
  const root = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "image-cache-"));
  try {
    const event = path.join(root, "event.json");
    writeFileSync(event, JSON.stringify({repository: {id: 42, default_branch: "main"}}));
    const env = {
      NDDEV_BUILDKIT_CACHE_ENDPOINT: "http://127.0.0.1:8750",
      NDDEV_BUILDKIT_CACHE_BUCKET: "ci-cache",
      GITHUB_REPOSITORY_ID: "42",
      GITHUB_REF: "refs/pull/9/merge",
      GITHUB_EVENT_PATH: event,
    };
    const image = plan().images[0];
    const {from, to} = buildCache(image, env);
    assert.equal(buildCache({...image, ssh_mount: "dependency-read"}, env), null,
      "SSH-mounted images must not import or export the shared cache");
    const {GITHUB_REPOSITORY_ID: _omitted, ...envWithoutRepoId} = env;
    assert.deepEqual(buildCache(image, envWithoutRepoId), {from, to});
    assert.equal(from.length, 2);
    assert.equal(
      to,
      from[0] + ",mode=max,compression=zstd,compression-level=3,touch_refresh=72h,upload_parallelism=12,ignore-error=true",
    );
    assert.match(from[0], /^type=s3,region=auto,use_path_style=true,prefix=buildkit\//);
    assert.equal(buildCache(image, {...env, RUNNER_NAME: "another-slot"}).to, to);
    assert.deepEqual(buildCache(image, {...env, GITHUB_REF: "refs/heads/main"}).from, [from[1]]);
    for (const variant of [{name: "another"}, {platform: "linux/arm64"}, {target: "dev"}])
      assert.notEqual(buildCache({...image, ...variant}, env).to, to);
    assert.notEqual(buildCache(image, {...env, GITHUB_REPOSITORY_ID: "43"}).to, to);
    const missingIdEvent = path.join(root, "missing-id.json");
    writeFileSync(missingIdEvent, JSON.stringify({repository: {default_branch: "main"}}));
    assert.throws(
      () => buildCache(image, {...envWithoutRepoId, GITHUB_EVENT_PATH: missingIdEvent}),
      /repository ID/,
    );
    assert.throws(() => buildCache(image, {...env, NDDEV_BUILDKIT_CACHE_ENDPOINT: "http://other:8750,"}), /loopback/);
  } finally { rmSync(root, {recursive: true, force: true}); }
});

test("image workflow exports the cache once and gates the registry solve on trace inspection", () => {
  const source = readFileSync(new URL("../.github/workflows/image.yml", import.meta.url), "utf8");
  const first = source.split("id: export\n")[1].split("      - name:")[0];
  const second = source.split("id: build\n")[1].split("      - name:")[0];
  const expression = (text, key) => text.match(new RegExp(key + ": (?:>-\\n\\s+)?\\$\\{\\{ (.+) \\}\\}"))?.[1];
  const normalize = (expr) => expr.replaceAll("inputs.check-artifact-traces", 'inputs["check-artifact-traces"]');
  const zstdRegistry = "type=registry,oci-mediatypes=true,compression=zstd,compression-level=3,force-compression=true";
  const zstdTrace = "type=oci,dest=/tmp/nddev-ci-image.oci.tar,compression=zstd,compression-level=3";
  const format = (template, value) => template.replace("{0}", value);
  assert.equal((source.match(/^\s+cache-to:/gm) ?? []).length, 1);
  assert.match(first, /type=gha,mode=max,compression=zstd,compression-level=3,ignore-error=true,scope=image-\{0\}/);
  assert.match(second, /push: true/);
  assert.ok(second.includes("outputs: " + zstdRegistry));
  assert.doesNotMatch(second, /cache-(?:from|to):/);
  const buildInputs = (block) => block.split("\n").filter((line) =>
    /^          (?:context|file|target|builder|build-args|network|allow|platforms|tags|labels|provenance|sbom):/.test(line) ||
    /^            (?:\$\{\{ (?:inputs\.build-args|steps\.builder\.outputs\.arguments)|org\.opencontainers\.image\.)/.test(line));
  assert.deepEqual(buildInputs(first), buildInputs(second));
  assert.ok(source.indexOf("id: export") < source.indexOf("id: traces"));
  assert.ok(source.indexOf("id: traces") < source.indexOf("id: build\n"));
  assert.match(source, /uses: \$\/actions\/artifact-traces/);
  assert.doesNotMatch(second, /always\(\)|failure\(\)|continue-on-error/);
  const secondIf = normalize(second.match(/if: (.+)/)[1]);
  for (const environment of ["self-hosted", "github-hosted"]) {
    for (const event_name of ["pull_request", "push"]) {
      for (const traces of [false, true]) {
        for (const push of [false, true]) {
          const publishing = event_name !== "pull_request" && push;
          const context = {github: {event_name}, inputs: {push, "check-artifact-traces": traces}, runner: {environment, temp: "/tmp"}, format};
          const evaluate = (key) => runInNewContext(normalize(expression(first, key)), context);
          assert.equal(evaluate("push"), !traces && publishing);
          assert.equal(evaluate("outputs"), traces ? zstdTrace : publishing ? zstdRegistry : environment === "self-hosted" ? "type=cacheonly" : "");
          assert.equal(runInNewContext(secondIf, context), traces && publishing);
        }
      }
    }
  }
});

test("ignored cache failures are reported from exporter vertices rather than unrelated build errors", async () => {
  const progress = (name, fields = {}) => JSON.stringify({vertexes: [{name, ...fields}]});
  const completed = {completed: "2026-01-01T00:00:00Z"};
  for (const name of ["exporting cache to Amazon S3", "exporting to GitHub Actions Cache"]) {
    assert.equal(await cacheExportStatus([progress(name), progress(name, completed)]), "false");
    assert.equal(await cacheExportStatus([progress(name), progress(name, {...completed, error: "connection refused"})]), "true");
    assert.equal(await cacheExportStatus([progress(name, {error: "failed"}), progress(name, completed)]), "true");
  }
  assert.equal(await cacheExportStatus([
    progress("importing cache manifest", {error: "missing"}),
    progress("[stage 1/2] RUN build", {error: "failed"}),
    JSON.stringify({logs: [{data: "exporting cache to Amazon S3 ERROR"}]}),
    "unrelated diagnostic",
  ]), "unknown");
  assert.equal(await cacheExportStatus([progress("exporting cache to Amazon S3")]), "unknown");
});

test("BuildKit cache stats deduplicate vertex updates and measure cache export duration", async () => {
  const progress = (vertexes) => JSON.stringify({vertexes});
  const exporter = {digest: "export", name: "exporting to GitHub Actions Cache"};
  const lines = [
    "not JSON",
    progress([{digest: "first"}, {digest: "second", cached: true}, {...exporter, started: "2026-01-01T00:00:00Z"}]),
    progress([{digest: "first", cached: true}, {digest: "second"}, {digest: "third"}, {...exporter, completed: "2026-01-01T00:00:01.250Z"}]),
    progress([{digest: "first"}]),
  ];
  assert.deepEqual(await buildCacheStats(lines), {vertices: 4, cached: 2, exportSeconds: 1.25});
  assert.deepEqual(await buildCacheStats([progress([{digest: "uncached"}])]), {vertices: 1, cached: 0});
  assert.deepEqual(await buildCacheStats(["{}", "not JSON"]), {});
  assert.deepEqual(await buildCacheStats([progress([{...exporter, completed: "2026-01-01T00:00:00Z"}])]), {vertices: 1, cached: 0});
});

test("cache diagnostics scope history to the exact build and write a structured result", {skip: process.platform === "win32"}, (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cache-diagnostics-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const entry = fileURLToPath(new URL("../lib/images.mjs", import.meta.url));
  const output = path.join(root, "output"), summary = path.join(root, "summary"), calls = path.join(root, "calls");
  writeFileSync(path.join(root, "docker"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CALLS"\nprintf "%s\\n" "$PROGRESS" >&2\nexit "$RESULT"\n', {mode: 0o700});
  const env = {PATH: root + path.delimiter + process.env.PATH, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
    BUILDER: "fixture", BUILD_METADATA: JSON.stringify({"buildx.build.ref": "fixture/node/abc123"}),
    CACHE_CONFIGURED: "true", CALLS: calls, RESULT: "0", PROGRESS: JSON.stringify({vertexes: [
      {name: "exporting cache to Amazon S3", error: "private endpoint details"},
    ]})};
  const run = (overrides = {}) => {
    for (const file of [output, summary]) writeFileSync(file, "");
    const stdout = execFileSync(process.execPath, [entry, "cache-diagnostics"], {env: {...env, ...overrides}, encoding: "utf8"});
    return {stdout, output: readFileSync(output, "utf8"), summary: readFileSync(summary, "utf8")};
  };
  const failed = run();
  assert.equal(failed.output, "cache-export-failed=true\n");
  assert.match(failed.stdout, /::warning::cache-export-failed:/);
  assert.match(failed.summary, /cache-export-failed:/);
  assert.doesNotMatch(failed.stdout + failed.summary, /private endpoint details/);
  assert.equal(readFileSync(calls, "utf8"), "buildx\nhistory\nlogs\n--builder\nfixture\n--progress\nrawjson\n--\nabc123\n");
  assert.equal(run({CACHE_CONFIGURED: "false", PROGRESS: JSON.stringify({vertexes: [
    {digest: "first", cached: true},
  ]})}).output, "cache-export-failed=false\nbuildkit-vertices=1\nbuildkit-cached=1\n");
  assert.equal(run({PROGRESS: JSON.stringify({vertexes: [
    {digest: "first", cached: true}, {digest: "export", name: "exporting cache to Amazon S3",
      started: "2026-01-01T00:00:00Z", completed: "2026-01-01T00:00:02Z"},
  ]})}).output, "cache-export-failed=false\nbuildkit-vertices=2\nbuildkit-cached=1\nbuildkit-export-seconds=2\n");
  assert.equal(run({PROGRESS: JSON.stringify({vertexes: [
    {name: "exporting to GitHub Actions Cache", completed: "2026-01-01T00:00:00Z"},
  ]})}).output, "cache-export-failed=false\n");
  for (const overrides of [{BUILD_METADATA: "{}"}, {RESULT: "1"}, {PROGRESS: "{}"}]) {
    const result = run(overrides);
    assert.equal(result.output, "cache-export-failed=unknown\n");
    assert.match(result.stdout + result.summary, /cache-export-diagnostics-unavailable/);
  }
});
