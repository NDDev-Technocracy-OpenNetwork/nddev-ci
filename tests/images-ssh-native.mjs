import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {createServer} from "node:net";
import {userInfo} from "node:os";
import path from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {zstdDecompressSync} from "node:zlib";
import {cleanup, initialize} from "../lib/images.mjs";

const entry = fileURLToPath(new URL("../lib/images.mjs", import.meta.url));
const pinnedImage = /^[a-zA-Z0-9][a-zA-Z0-9./:_-]*@sha256:[a-f0-9]{64}$/;

function scan(bytes, markers, surface) {
  assert.ok(markers.every((marker) => !bytes.includes(marker)), "Fixture credential material appeared in " + surface);
}

async function captureBuild(plan, env, planFile, markers) {
  writeFileSync(planFile, JSON.stringify(plan, null, 2) + "\n");
  const child = spawn(process.execPath, [entry, "produce", planFile],
    {env: {...env, BUILDKIT_PROGRESS: "plain"}, stdio: ["ignore", "pipe", "pipe"], timeout: 300000});
  const stdout = [], stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const [code] = await once(child, "close");
  const output = Buffer.concat(stdout), errors = Buffer.concat(stderr);
  const logMarkers = [...markers, "image-ssh-fixture-", "SSH_AUTH_SOCK="];
  scan(output, logMarkers, "build stdout");
  scan(errors, logMarkers, "build stderr");
  const logs = output.toString() + "\n" + errors.toString();
  if (code !== 0) return {code, logs};
  const receipt = JSON.parse(readFileSync(path.join(env.GITHUB_WORKSPACE, plan.output, "images.json"), "utf8"));
  return {code, logs, receipt};
}

function command(program, args, options = {}) {
  const result = spawnSync(program, args, {timeout: 30000, maxBuffer: 16 * 1024 * 1024, ...options});
  assert.equal(result.status, 0, program + " failed: " + (result.error?.code ?? result.status));
  return result.stdout;
}

function commit(cwd, message) {
  command("git", ["add", "."], {cwd});
  command("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", message], {cwd});
  return command("git", ["rev-parse", "HEAD"], {cwd}).toString().trim();
}

function write(dir, file, data) {
  writeFileSync(path.join(dir, file), data, {mode: 0o600});
}

function fixtureBuilderConfig(root) {
  const config = path.join(root, "buildkitd.toml");
  const mirrors = JSON.parse(command("docker", ["info", "--format", "{{json .RegistryConfig.Mirrors}}"]));
  const urls = (mirrors ?? []).map((mirror) => new URL(mirror));
  const hosts = urls.map((url) => url.host + url.pathname.replace(/\/$/, ""));
  const plain = new Set(urls.filter((url) => url.protocol === "http:").map((url) => url.host));
  write(root, "buildkitd.toml", [
    '[registry."docker.io"]',
    "  mirrors = " + JSON.stringify(hosts),
    ...[...plain].map((host) => "[registry." + JSON.stringify(host) + "]\n  http = true"),
  ].join("\n") + "\n");
  return config;
}

function builderResources(builder) {
  const container = "buildx_buildkit_" + builder + "0";
  return [
    [["buildx", "inspect", "--", builder], /no builder .* found/],
    [["container", "inspect", "--", container], /no such container/i],
    [["volume", "inspect", "--", container + "_state"], /no such volume/i],
  ].map(([args, missing]) => {
    const result = spawnSync("docker", args, {encoding: "utf8", timeout: 30000});
    if (result.status === 0) return true;
    assert.equal(result.status, 1);
    assert.match(result.stderr, missing);
    return false;
  });
}

function fixtureRepository(dir) {
  mkdirSync(dir); mkdirSync(path.join(dir, "src"));
  command("git", ["init", "-q"], {cwd: dir});
  write(dir, "Cargo.toml", '[package]\nname = "locked-fixture"\nversion = "0.1.0"\nedition = "2024"\n');
  write(dir, "src/lib.rs", 'pub const VALUE: &str = "locked-revision";\n');
  const revision = commit(dir, "Add the locked revision");
  write(dir, "src/lib.rs", 'pub const VALUE: &str = "branch-tip";\n');
  assert.notEqual(commit(dir, "Advance beyond the locked revision"), revision);
  return revision;
}

function createOrigin(keys, repository, user) {
  const config = path.join(keys, "sshd.conf");
  write(keys, "sshd.conf", [
    "HostKey " + path.join(keys, "host"),
    "AuthorizedKeysFile " + path.join(keys, "read.pub"),
    "AllowUsers " + user,
    "AuthenticationMethods publickey",
    "DisableForwarding yes",
    "PermitTTY no",
    "StrictModes no",
    "ForceCommand git-upload-pack " + repository,
  ].join("\n") + "\n");
  const sessions = new Set();
  let connections = 0;
  const server = createServer({pauseOnConnect: true}, (socket) => {
    connections++;
    const session = spawn("/usr/sbin/sshd", ["-i", "-f", config], {stdio: [socket, socket, "ignore"]});
    const exited = new Promise((resolve) => {
      session.once("error", resolve);
      session.once("close", resolve);
    });
    sessions.add(exited);
    void exited.then(() => sessions.delete(exited));
    socket.destroy();
  });
  return {
    server,
    connections: () => connections,
    async close() {
      if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      await Promise.all(sessions);
    },
  };
}

function assertCleanArchive(archive, markers, expectedProof) {
  const member = (name) => command("tar", ["-xOf", archive, "--", name]);
  const blob = ({digest}) => member("blobs/sha256/" + digest.slice(7));
  const json = (desc) => JSON.parse(blob(desc));
  const index = json(JSON.parse(member("index.json")).manifests[0]);
  const manifest = json(index.manifests.find((row) => row.platform.os === "linux"));
  const attestation = json(index.manifests.find((row) => row.platform.os === "unknown"));
  const config = json(manifest.config);
  assert.ok(config.history.length > 0);
  scan(blob(manifest.config), markers, "image config and history");
  assert.ok(manifest.layers.length > 0);
  for (const layer of manifest.layers) {
    assert.match(layer.mediaType, /\+zstd$/);
    scan(zstdDecompressSync(blob(layer), {maxOutputLength: 16 * 1024 * 1024}), markers, "decompressed layer");
  }
  assert.equal(command("tar", ["-I", "zstd", "-xOf", "-", "--", "proof"], {input: blob(manifest.layers.at(-1))}).toString(),
    expectedProof);
  const provenance = attestation.layers.find((row) => /^https:\/\/slsa\.dev\/provenance\//.test(
    row.annotations?.["in-toto.io/predicate-type"] ?? ""));
  assert.ok(provenance, "Expected the max-mode provenance attestation");
  scan(blob(provenance), markers, "provenance");
  const scanEncoded = (value) => {
    if (typeof value === "string" && value.length >= 24 && /^[A-Za-z0-9+/]+={0,2}$/.test(value))
      scan(Buffer.from(value, "base64"), markers, "encoded provenance");
    if (value && typeof value === "object") Object.values(value).forEach(scanEncoded);
  };
  scanEncoded(json(provenance));
}

test("managed BuildKit qualifies SSH mounts, isolated cache and clean outputs", {timeout: 600000}, async (t) => {
  const base = process.env.NDDEV_CI_IMAGE_SSH_FIXTURE_BASE;
  assert.match(base ?? "", pinnedImage,
    "Supply a digest-pinned fixture base with Cargo, Git, OpenSSH and a Rust linker.");
  const buildkit = process.env.NDDEV_CI_IMAGE_SSH_FIXTURE_BUILDKIT;
  assert.match(buildkit ?? "", pinnedImage, "Supply the digest-pinned BuildKit worker image.");
  assert.ok(process.env.BUILDX_BUILDER, "Prepare the managed BuildKit provider first.");
  assert.equal(command("stat", ["-f", "-c", "%T", "/dev/shm"]).toString().trim(), "tmpfs");
  const root = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? "/tmp", "images-ssh-native-"));
  const keys = mkdtempSync("/dev/shm/image-ssh-");
  const source = path.join(root, "source"), temporary = path.join(root, "temporary");
  const context = path.join(source, "context"), repo = path.join(root, "dependency");
  const marker = "image-ssh-fixture-" + randomUUID(), socket = path.join(keys, "agent.sock");
  const cacheMarker = "dependency-cache-" + randomUUID();
  let env, origin, agent, privateBuilder;
  const builders = new Set();
  try {
    const revision = fixtureRepository(repo);
    for (const name of ["read", "host"])
      command("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name === "read" ? marker : "fixture-host", "-f", path.join(keys, name)]);
    const agentSetup = command("ssh-agent", ["-s", "-a", socket]).toString();
    agent = Number(/SSH_AGENT_PID=(\d+);/.exec(agentSetup)?.[1]);
    assert.ok(Number.isSafeInteger(agent) && agent > 1);
    const socketEnv = {...process.env, SSH_AUTH_SOCK: socket};
    command("ssh-add", [path.join(keys, "read")], {env: socketEnv});
    const privateLines = readFileSync(path.join(keys, "read"), "utf8").split("\n")
      .filter((line) => /^[A-Za-z0-9+/]{32,}={0,2}$/.test(line));
    const publicIdentity = readFileSync(path.join(keys, "read.pub"), "utf8").split(" ")[1];
    assert.ok(publicIdentity && Buffer.from(privateLines.join(""), "base64").includes(marker), "Expected the synthetic key marker");
    const markers = [marker, socket, publicIdentity, ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" "), ...privateLines];

    const user = userInfo().username;
    origin = createOrigin(keys, repo, user);
    origin.server.listen(0, "127.0.0.1");
    await once(origin.server, "listening");
    const port = origin.server.address().port;
    const url = "ssh://" + user + "@127.0.0.1:" + port + "/dependency.git";
    mkdirSync(context, {recursive: true}); mkdirSync(temporary); mkdirSync(path.join(context, "src"));
    write(context, "known_hosts", "[127.0.0.1]:" + port + " " + readFileSync(path.join(keys, "host.pub"), "utf8"));
    write(context, "Cargo.toml", '[package]\nname = "image-fixture"\nversion = "0.1.0"\nedition = "2024"\n\n' +
      '[dependencies]\nlocked-fixture = { git = "' + url + '", rev = "' + revision + '" }\n');
    write(context, "Cargo.lock", 'version = 4\n\n[[package]]\nname = "image-fixture"\nversion = "0.1.0"\n' +
      'dependencies = ["locked-fixture"]\n\n[[package]]\nname = "locked-fixture"\nversion = "0.1.0"\n' +
      'source = "git+' + url + '?rev=' + revision + '#' + revision + '"\n');
    write(context, "src/main.rs", 'fn main() { std::fs::write("/proof", locked_fixture::VALUE).unwrap(); }\n');
    mkdirSync(path.join(context, "src-warm"));
    write(context, "src-warm/main.rs",
      'fn main() { std::fs::write("/proof", format!("{}-warm", locked_fixture::VALUE)).unwrap(); }\n');
    write(context, "Dockerfile", [
      "FROM " + base + " AS build",
      "WORKDIR /work",
      "COPY Cargo.toml Cargo.lock known_hosts ./",
      "RUN mkdir src && touch src/main.rs",
      "RUN --mount=type=ssh,id=fixture-read,required=true --mount=type=ssh,id=other,target=/other-agent" +
        " test ! -S /other-agent && CARGO_NET_GIT_FETCH_WITH_CLI=true" +
        " GIT_SSH_COMMAND='ssh -F /dev/null -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/work/known_hosts'" +
        " cargo fetch --locked # " + cacheMarker,
      "ARG APP_SOURCE=src",
      "COPY ${APP_SOURCE}/ src/",
      "RUN --network=none cargo run --quiet --locked --offline",
      "FROM scratch",
      "COPY --from=build /proof /proof",
    ].join("\n") + "\n");
    write(context, "Plain", [
      "FROM " + base + " AS check",
      "COPY known_hosts /fixture-known-hosts",
      "RUN --mount=type=ssh,id=default,target=/default-agent --mount=type=ssh,id=fixture-read,target=/fixture-agent" +
        " test ! -S /default-agent && test ! -S /fixture-agent && printf plain > /proof",
      "FROM scratch",
      "COPY --from=check /proof /proof",
    ].join("\n") + "\n");
    write(context, "Broken", "FROM scratch\nCOPY missing /missing\n");
    command("git", ["init", "-q"], {cwd: source});
    env = {...socketEnv, IMAGE_BUILD_NETWORK: "host", IMAGE_BUILD_ARGUMENTS: "", GITHUB_REPOSITORY: "example/image-fixture",
      GITHUB_SHA: commit(source, "Lock the fixture dependency"), GITHUB_RUN_ID: "403", GITHUB_RUN_ATTEMPT: "1",
      GITHUB_JOB: "image", GITHUB_WORKSPACE: source, RUNNER_TEMP: temporary};
    const mappings = JSON.stringify({"fixture-read": socket, default: socket, other: socket});
    const prepare = (config) => Object.assign(config, Object.fromEntries(initialize(config).trim().split("\n").map((line) => {
      const equal = line.indexOf("=");
      return [line.slice(0, equal), line.slice(equal + 1)];
    })));
    prepare(env);
    const newJob = (job) => {
      const temporary = path.join(root, job); mkdirSync(temporary);
      return prepare({...env, GITHUB_JOB: job, RUNNER_TEMP: temporary});
    };
    const builderName = (id, config = env) =>
      command(process.execPath, [entry, "ssh-builder", id], {env: config}).toString().trim();
    const provision = (name) => {
      command("docker", ["buildx", "create", "--name", name, "--driver", "docker-container",
        "--driver-opt", "image=" + buildkit, "--driver-opt", "network=host",
        "--buildkitd-config", fixtureBuilderConfig(root),
        "--buildkitd-flags", "--allow-insecure-entitlement network.host"]);
      builders.add(name);
      return name;
    };
    const bootstrap = (name) => command("docker", ["buildx", "inspect", "--bootstrap", "--", name], {timeout: 90000});
    const mountImage = {name: "locked", context: "context", dockerfile: "context/Dockerfile",
      public_build_args: {}, platform: "linux/amd64", ssh_mount: "fixture-read"};
    const {ssh_mount: _unused, ...plain} = mountImage;
    const plan = {schema: 1, output: "dist/cold",
      images: [{...plain, name: "plain", dockerfile: "context/Plain"}, mountImage]};
    const build = (value, config = env) => captureBuild(value, config, path.join(root, "plan.json"), markers);

    await t.test("missing mount refuses a cold batch and names the image and mount", async () => {
      const result = await build(plan, {...env, NDDEV_CI_IMAGE_SSH_SOCKETS: "{}"});
      assert.equal(result.code, 1, result.logs);
      assert.match(result.logs, /Image locked requires SSH mount fixture-read/);
      assert.equal(existsSync(path.join(source, plan.output)), false);
      assert.equal(origin.connections(), 0);
    });

    env.NDDEV_CI_IMAGE_SSH_SOCKETS = mappings;
    await t.test("SSH workloads require a dedicated worker and ordinary workloads cannot select it", async () => {
      const missingBuilder = await build(plan);
      assert.equal(missingBuilder.code, 1, missingBuilder.logs);
      assert.match(missingBuilder.logs, /requires the job's dedicated BuildKit builder for SSH mount fixture-read/);
      assert.equal(existsSync(path.join(source, plan.output)), false);
      privateBuilder = provision(builderName("fixture-read"));
      assert.notEqual(builderName("Fixture-Read"), privateBuilder);
      const name = privateBuilder;
      const ordinary = await build({...plan, images: [plan.images[0]]}, {...newJob("ordinary"), BUILDX_BUILDER: name});
      assert.equal(ordinary.code, 1, ordinary.logs);
      assert.match(ordinary.logs, /Images without an SSH mount require an ordinary BuildKit builder/);
      assert.equal(existsSync(path.join(source, plan.output)), false);
      assert.equal(origin.connections(), 0);
    });
    const coldBuild = await build(plan);
    assert.equal(coldBuild.code, 0, coldBuild.logs);
    assert.ok(coldBuild.logs.includes('building with "' + env.BUILDX_BUILDER + '" instance'));
    assert.ok(coldBuild.logs.includes('building with "' + privateBuilder + '" instance'));
    const cold = coldBuild.receipt;
    assert.ok(origin.connections() > 0, "Cold build did not contact the SSH fixture");
    await t.test("the dependency cache record belongs only to the dedicated worker", () => {
      const cacheRecords = (builder) => command("docker", ["buildx", "du", "--builder", builder,
        "--filter", "description~=" + cacheMarker, "--format", "{{.Description}}"]).toString().trim();
      assert.ok(cacheRecords(privateBuilder).includes(cacheMarker));
      assert.equal(cacheRecords(env.BUILDX_BUILDER), "");
    });
    await t.test("cold build uses the exact locked dependency and exports only the intended image data", () => {
      for (const file of ["archive", "load_archive"]) {
        assertCleanArchive(path.join(source, plan.output, cold.images[0][file]), markers, "plain");
        assertCleanArchive(path.join(source, plan.output, cold.images[1][file]), markers, "locked-revision");
      }
      t.diagnostic("Cold fixture revision " + revision + ", OCI index " + cold.images[1].oci_index_digest);
    });
    await origin.close();
    const replay = await build(plan, {...env, NDDEV_CI_IMAGE_SSH_SOCKETS: undefined, SSH_AUTH_SOCK: undefined});
    assert.equal(replay.code, 0, replay.logs);
    assert.deepEqual(replay.receipt, cold);

    await t.test("source-only change rebuilds offline after the SSH origin stops", async () => {
      const warmPlan = {...plan, output: "dist/warm",
        images: [{...mountImage, name: "locked-warm", public_build_args: {APP_SOURCE: "src-warm"}}]};
      const warm = await build(warmPlan);
      assert.equal(warm.code, 0, warm.logs);
      assert.match(warm.logs, /(#\d+) .*cargo fetch --locked[^\r\n]*\r?\n\1 CACHED/);
      assertCleanArchive(path.join(source, warmPlan.output, warm.receipt.images[0].archive), markers, "locked-revision-warm");
    });

    const foreignJob = newJob("foreign");
    const foreignBuilder = provision(builderName("fixture-read", foreignJob));
    bootstrap(foreignBuilder);
    await t.test("completion removes this job's worker and cache, preserving a foreign worker", () => {
      assert.deepEqual(builderResources(privateBuilder), [true, true, true]);
      command(process.execPath, [entry, "cleanup"], {env});
      assert.deepEqual(builderResources(privateBuilder), [false, false, false]);
      command(process.execPath, [entry, "cleanup"], {env});
      assert.deepEqual(builderResources(privateBuilder), [false, false, false]);
      assert.deepEqual(builderResources(foreignBuilder), [true, true, true]);
    });

    await t.test("preflight failure removes a recorded cache volume left without its builder", async () => {
      const orphanJob = newJob("orphan");
      const orphan = provision(builderName("fixture-read", orphanJob));
      bootstrap(orphan);
      command("docker", ["buildx", "rm", "--keep-state", "--", orphan]);
      assert.deepEqual(builderResources(orphan), [false, false, true]);
      const failed = await build({...plan, output: "dist/preflight"}, {...orphanJob, NDDEV_CI_IMAGE_SSH_SOCKETS: "{}"});
      assert.equal(failed.code, 1, failed.logs);
      assert.match(failed.logs, /Image locked requires SSH mount fixture-read/);
      assert.deepEqual(builderResources(orphan), [false, false, false]);
      assert.deepEqual(builderResources(foreignBuilder), [true, true, true]);
    });

    await t.test("failed production removes the worker and cache before shared cleanup runs again", async () => {
      const failedJob = newJob("failed");
      const failedBuilder = provision(builderName("fixture-read", failedJob));
      bootstrap(failedBuilder);
      assert.deepEqual(builderResources(failedBuilder), [true, true, true]);
      const broken = {...plan, output: "dist/failed", images: [{...mountImage, dockerfile: "context/Broken"}]};
      const failed = await build(broken, failedJob);
      assert.equal(failed.code, 1, failed.logs);
      assert.match(failed.logs, /Canonical image build failed/);
      assert.equal(existsSync(path.join(source, broken.output, "images.json")), false);
      assert.deepEqual(builderResources(failedBuilder), [false, false, false]);
      command(process.execPath, [entry, "cleanup"], {env: failedJob});
      assert.deepEqual(builderResources(foreignBuilder), [true, true, true]);
    });
  } finally {
    try {
      try { if (env) cleanup(env); }
      finally {
        for (const name of builders) {
          if (builderResources(name)[0]) command("docker", ["buildx", "rm", "--", name]);
          const container = "buildx_buildkit_" + name + "0";
          const [, worker, volume] = builderResources(name);
          if (worker) command("docker", ["container", "rm", "--force", "--", container]);
          if (volume) command("docker", ["volume", "rm", "--", container + "_state"]);
        }
      }
    }
    finally {
      if (origin) await origin.close();
      if (agent > 1) process.kill(agent, "SIGTERM");
      rmSync(keys, {recursive: true, force: true});
      rmSync(root, {recursive: true, force: true});
    }
  }
});
