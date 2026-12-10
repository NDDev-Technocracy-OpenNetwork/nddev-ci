// Runs the new-clones merge stop locally: the working tree, or a commit, against its merge base
// with the base branch, under the base's .jscpd.json and the pinned jscpd.
//   node tools/check-new-clones.mjs [--base origin/dev] [--commit <rev>] [--jscpd <path>]
//   node tools/check-new-clones.mjs prepare
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareClones, jscpdSpec, readClonePolicy } from "../lib/new-clones.mjs";
import { loadRegistrySource, resolveTool } from "../lib/registry-resolve.mjs";
import { installHostedTool } from "../lib/tool-prepare.mjs";

const archiveRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preparedJscpd = path.join(archiveRoot, "bin", "jscpd");

class UsageError extends Error {}

function git(cwd, args, env = process.env) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 64 << 20 });
  if (result.status !== 0) throw new UsageError(`git ${args[0]} failed: ${(result.stderr || "").trim()}`);
  return result.stdout.trim();
}

// The protected snapshot when one is given, otherwise the release's hosted manifest: the sources
// the merge stop pins jscpd from.
const registry = (env) => loadRegistrySource({ NDDEV_CI_REGISTRY_SNAPSHOT: env.NDDEV_CI_REGISTRY_SNAPSHOT ?? "" }, { managed: false });

export function pinnedJscpdVersion(env = process.env) {
  return resolveTool(registry(env), "jscpd").version;
}

// The working tree, untracked files included and ignored files left out, as a commit object. A
// temporary index keeps the user's index and worktree as they are.
export function snapshotWorkingTree(cwd, env = process.env) {
  const scratch = mkdtempSync(path.join(tmpdir(), "nddev-ci-clones-index-"));
  try {
    const indexEnv = { ...env, GIT_INDEX_FILE: path.join(scratch, "index") };
    git(cwd, ["read-tree", "HEAD"], indexEnv);
    git(cwd, ["add", "-A"], indexEnv);
    const tree = git(cwd, ["write-tree"], indexEnv);
    return git(cwd, ["commit-tree", tree, "-p", "HEAD", "-m", "working tree for the clone check"], {
      ...env,
      GIT_AUTHOR_NAME: "nddev-ci", GIT_AUTHOR_EMAIL: "nddev-ci@localhost",
      GIT_COMMITTER_NAME: "nddev-ci", GIT_COMMITTER_EMAIL: "nddev-ci@localhost",
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function findJscpd(explicit) {
  if (explicit) return path.resolve(explicit);
  if (existsSync(preparedJscpd)) return preparedJscpd;
  return "jscpd";
}

// Runs one command and gives its status and combined output; a command that cannot start has no
// status.
export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, { ...options, encoding: "utf8", maxBuffer: 64 << 20 });
  return {
    status: result.error ? null : result.status,
    output: `${result.stdout || ""}${result.stderr || ""}${result.error ? `${result.error.message}\n` : ""}`,
  };
}

export function checkJscpdVersion(jscpd, expected, run = runCommand) {
  const result = run(jscpd, ["--version"]);
  if (result.status !== 0) {
    throw new UsageError(`jscpd ${expected} is required: run "node tools/check-new-clones.mjs prepare" or pass --jscpd.`);
  }
  const reported = result.output.trim().split(/\s+/).find((word) => /^v?\d+\.\d+\.\d+$/.test(word))?.replace(/^v/, "");
  if (reported !== expected) {
    throw new UsageError(`jscpd ${reported || "of an unknown version"} differs from the pinned ${expected}.`);
  }
}

function parse(argv) {
  const options = { base: "origin/dev", commit: "", jscpd: "" };
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index].replace(/^--/, "");
    if (!argv[index].startsWith("--") || !Object.hasOwn(options, name) || index + 1 >= argv.length) {
      throw new UsageError("Usage: check-new-clones.mjs [--base <ref>] [--commit <rev>] [--jscpd <path>] | prepare");
    }
    options[name] = argv[++index];
  }
  return options;
}

export async function check(argv, {
  cwd = process.cwd(), env = process.env, write = (text) => process.stdout.write(text), run = runCommand,
} = {}) {
  const options = parse(argv);
  const root = git(cwd, ["rev-parse", "--show-toplevel"]);
  const base = git(root, ["rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`]);
  const commit = options.commit
    ? git(root, ["rev-parse", "--verify", "--end-of-options", `${options.commit}^{commit}`])
    : snapshotWorkingTree(root, env);
  const mergeBase = git(root, ["merge-base", base, commit]);
  if (readClonePolicy(root, mergeBase, env) === null) {
    write(`The clone stop is not enabled: ${options.base} has no .jscpd.json at the merge base ${mergeBase}.\n`);
    return 0;
  }
  const jscpd = findJscpd(options.jscpd);
  checkJscpdVersion(jscpd, pinnedJscpdVersion(env), run);
  const scratchDir = mkdtempSync(path.join(tmpdir(), "nddev-ci-clones-"));
  try {
    const result = await compareClones({ cwd: root, env, mergeBase, commit, jscpd, scratchDir, capture: run });
    write(result.output);
    return result.status === 0 ? 0 : 1;
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

/** Installs the pinned jscpd into the archive's bin through the merge stop's hosted preparation. */
export function prepare(env = process.env, binDir = path.dirname(preparedJscpd)) {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) {
    throw new UsageError(`The pinned jscpd is published here for Linux x64 and arm64; put jscpd ${pinnedJscpdVersion(env)} on PATH instead.`);
  }
  mkdirSync(binDir, { recursive: true });
  const stagingDir = mkdtempSync(path.join(tmpdir(), "nddev-ci-jscpd-"));
  try {
    const chosen = installHostedTool({
      toolName: "jscpd", defaultRepository: jscpdSpec.repository, defaultAsset: jscpdSpec.asset,
      tarMember: jscpdSpec.member, callerPins: {}, snapshot: registry(env), arch: process.arch,
      binDir, stagingDir, environment: env,
    });
    console.log(`Prepared jscpd ${chosen.version} at ${path.join(binDir, "jscpd")}.`);
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "prepare" && argv.length === 1) prepare();
    else process.exitCode = await check(argv);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
