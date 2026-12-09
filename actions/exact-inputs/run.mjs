import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseToml } from "../../lib/toml.mjs";

const repositoryName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const commitSha = /^[a-f0-9]{40}$/;
const pathSegment = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const maxManifestBytes = 128 * 1024;
const workPrefix = "nddev-ci-exact-";

function requireInput(condition, message) {
  if (!condition) throw new Error(message);
}

export function exactSources(text, policyText, keysText) {
  let manifest, policy;
  try {
    manifest = parseToml(text);
    policy = JSON.parse(policyText);
  } catch {
    throw new Error("The exact input manifest or source policy is malformed.");
  }
  requireInput(manifest["schema-version"] === 1 && manifest.inputs &&
    typeof manifest.inputs === "object" && !Array.isArray(manifest.inputs),
  "Expected a schema-1 exact input manifest.");
  const requested = Object.values(manifest.inputs);
  requireInput(Array.isArray(policy) && requested.length > 0 && requested.length === policy.length,
    "The manifest must name the complete approved source set.");

  const keys = new Map();
  const keyBytes = new Set();
  const end = "-----END OPENSSH PRIVATE KEY-----";
  const blocks = keysText.trim().replaceAll("\r\n", "\n").split(end);
  requireInput(blocks.pop()?.trim() === "", "The read-only deploy-key bundle is malformed.");
  for (const block of blocks) {
    const [repository, begin, ...lines] = block.trim().split("\n");
    const key = lines.join("\n");
    const identity = lines.join("");
    requireInput(repositoryName.test(repository) && begin === "-----BEGIN OPENSSH PRIVATE KEY-----" &&
      /^[A-Za-z0-9+/=\n]+$/.test(key) && !keys.has(repository) && !keyBytes.has(identity),
    "Each approved repository requires its own OpenSSH deploy key.");
    keyBytes.add(identity);
    keys.set(repository, [begin, key, end, ""].join("\n"));
  }
  requireInput(keys.size === policy.length, "The deploy-key bundle must match the approved source set.");

  const directories = new Set();
  return policy.map((source) => {
    requireInput(source && typeof source === "object" && !Array.isArray(source) &&
      Object.keys(source).every((key) => ["repository", "commit", "history"].includes(key)) &&
      typeof source.repository === "string" && repositoryName.test(source.repository) &&
      typeof source.commit === "string" && commitSha.test(source.commit) &&
      (source.history === undefined || typeof source.history === "boolean"),
    "The source policy must name exact repository and commit identities.");
    const directory = source.repository.split("/")[1];
    requireInput(!directories.has(directory.toLowerCase()), "Approved source directory names must be distinct.");
    directories.add(directory.toLowerCase());
    const matches = requested.filter((record) => record?.repository === source.repository);
    requireInput(matches.length === 1 && matches[0].commit === source.commit && keys.has(source.repository),
      "The manifest and deploy keys must match the approved repository and commit identities.");
    return { ...source, directory, key: keys.get(source.repository) };
  });
}

function git(cwd, args, environment) {
  const result = spawnSync("git", args, {
    cwd, env: environment, encoding: "utf8", timeout: 180_000, maxBuffer: maxManifestBytes,
    stdio: ["ignore", "pipe", "ignore"],
  });
  requireInput(result.status === 0, "Git could not " + args[0] + " the exact input.");
  return result.stdout;
}

function gitEnvironment(environment) {
  return {
    PATH: environment.PATH,
    HTTPS_PROXY: environment.HTTPS_PROXY,
    https_proxy: environment.https_proxy,
    NO_PROXY: environment.NO_PROXY,
    no_proxy: environment.no_proxy,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function manifestAtCommit(workspace, commit, file, environment) {
  requireInput(commitSha.test(commit) && file.split("/").every((part) => pathSegment.test(part)),
    "The manifest must be a plain file path at the exact workflow commit.");
  requireInput(git(workspace, ["rev-parse", "--verify", "HEAD"], environment).trim() === commit,
    "The project checkout changed before source acquisition.");
  const entry = git(workspace, ["ls-tree", commit, "--", file], environment);
  requireInput(/^100(?:644|755) blob [a-f0-9]{40}\t/.test(entry), "Expected a tracked regular manifest file.");
  const object = commit + ":" + file;
  const bytes = Number(git(workspace, ["cat-file", "-s", object], environment));
  requireInput(Number.isSafeInteger(bytes) && bytes > 0 && bytes < maxManifestBytes,
    "The exact input manifest exceeds its size limit.");
  return git(workspace, ["cat-file", "blob", object], environment);
}

function shellWord(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function acquireSource(directory, source, keyFile, environment) {
  const knownHosts = fileURLToPath(new URL("../protected-git/github-known-hosts", import.meta.url));
  const relay = fileURLToPath(new URL("../../lib/ssh-connect.mjs", import.meta.url));
  const ssh = [
    "ssh", "-F", "/dev/null", "-p", "443", "-i", keyFile,
    "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none",
    "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlias=github.com",
    "-o", 'UserKnownHostsFile="' + knownHosts.replaceAll("%", "%%") + '"',
    "-o", "GlobalKnownHostsFile=/dev/null", "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
  ];
  if (environment.HTTPS_PROXY || environment.https_proxy) {
    ssh.push("-o", "ProxyCommand=" + [process.execPath, relay]
      .map((part) => shellWord(part.replaceAll("%", "%%"))).join(" ") + " %h %p");
  }
  mkdirSync(directory, { mode: 0o700 });
  git(directory, ["init", "--bare", "--quiet", "--template="], environment);
  const remote = "ssh://git@ssh.github.com/" + source.repository + ".git";
  git(directory, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules",
    ...(source.history ? [] : ["--depth=1"]), remote, source.commit], {
    ...environment,
    SHELL: "/bin/sh",
    GIT_ALLOW_PROTOCOL: "ssh",
    GIT_SSH_COMMAND: ssh.map(shellWord).join(" "),
  });
  const fetched = git(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"], environment);
  requireInput(fetched.trim() === source.commit, "The fetched commit differs from the approved pin.");
}

export function cleanup(root, runnerTemp) {
  if (!root) return;
  const temp = realpathSync(runnerTemp);
  requireInput(path.dirname(root) === temp && /^nddev-ci-exact-[A-Za-z0-9]{6}$/.test(path.basename(root)),
    "Refusing to clean outside the exact input directory.");
  rmSync(root, { recursive: true, force: true });
}

export function stage(environment) {
  requireInput(environment.RUNNER_OS === "Linux", "Protected acquisition requires the managed Linux lane.");
  const gitEnv = gitEnvironment(environment);
  const manifest = manifestAtCommit(environment.GITHUB_WORKSPACE, environment.GITHUB_SHA ?? "",
    environment.INPUT_MANIFEST ?? "", gitEnv);
  const sources = exactSources(manifest, environment.INPUT_SOURCES ?? "", environment["INPUT_READ-KEYS"] ?? "");
  const root = mkdtempSync(path.join(realpathSync(environment.RUNNER_TEMP), workPrefix));
  try {
    appendFileSync(environment.GITHUB_STATE, "exact-input-root=" + root + "\n");
    const inputs = path.join(root, "inputs");
    const reports = path.join(root, "reports");
    const credentials = path.join(root, "credentials");
    mkdirSync(inputs, { mode: 0o700 });
    mkdirSync(reports, { mode: 0o700 });
    mkdirSync(credentials, { mode: 0o700 });
    try {
      const keyFile = path.join(credentials, "key");
      for (const { key, ...source } of sources) {
        writeFileSync(keyFile, key, { flag: "wx", mode: 0o600 });
        acquireSource(path.join(inputs, source.directory), source, keyFile, gitEnv);
        rmSync(keyFile);
      }
    } finally {
      rmSync(credentials, { recursive: true, force: true });
    }
    appendFileSync(environment.GITHUB_OUTPUT,
      "directory=" + root + "\narguments=" + JSON.stringify([inputs, reports]) + "\n");
    console.log("Acquired " + sources.length + " exact Git inputs and removed the deploy keys.");
  } catch (error) {
    cleanup(root, environment.RUNNER_TEMP);
    throw error;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    stage(process.env);
  } catch (error) {
    console.error("::error::" + error.message);
    process.exitCode = 1;
  }
}
