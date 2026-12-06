// Shared Linux tool preparation and CLI helpers for merge-stops, security-tools and image-builder.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findManagedTool, loadRegistrySource, resolveTool, resolveToolDigest } from "./registry-resolve.mjs";
import { ActionError } from "./release-asset.mjs";
import { managedRunner } from "./runner-profile.mjs";

export const sha256Pattern = /^[0-9a-f]{64}$/;
export const semverPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export function parseCallerPins(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ActionError("tool-pins must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ActionError("tool-pins must be a JSON object mapping tool names to version and sha256 pins.");
  }
  return parsed;
}

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function curlToFile(url, output, headers, environment) {
  const args = [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--write-out",
    "%{http_code}",
    "--max-time",
    "180",
    "--max-filesize",
    "268435456",
  ];
  for (const header of headers) args.push("-H", header);
  args.push("--output", output, url);
  const transient = new Set([5, 6, 7, 18, 28, 52, 55, 56, 92]);
  for (let attempt = 0; attempt <= 3; attempt++) {
    const res = spawnSync("curl", args, { env: environment, encoding: "utf8", timeout: 190000 });
    if (!res.error && res.status === 0) return;
    const retryable = res.error?.code === "ETIMEDOUT" ||
      transient.has(res.status) || (res.status === 22 && /^5[0-9]{2}$/.test(res.stdout.trim()));
    if (!retryable || attempt === 3) break;
    rmSync(output, { force: true });
    const delay = 250 * 2 ** attempt + Math.floor(Math.random() * 250);
    console.log(`Retrying transient tool download failure (${attempt + 1}/3).`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
  }
  throw new ActionError(`Could not download tool archive from ${new URL(url).host}.`);
}

export function resolvePinDigest(toolName, pin, arch) {
  const version = pin.version;
  const expectedSha = typeof pin.sha256 === "string" ? pin.sha256 : pin.sha256?.[arch];
  if (!semverPattern.test(version ?? "") || !sha256Pattern.test(expectedSha ?? "")) {
    throw new ActionError(`Tool ${toolName} requires an exact version and ${arch} SHA-256.`);
  }
  return { version, expectedSha };
}

export function resolveHostedToolSelection({
  toolName,
  defaultRepository,
  defaultAsset,
  callerPins,
  snapshot,
  arch,
}) {
  const caller = callerPins[toolName];
  if (caller) {
    const { version, expectedSha } = resolvePinDigest(toolName, caller, arch);
    resolveTool(snapshot, toolName, version);
    return {
      version,
      expectedSha,
      repository: caller.repository || defaultRepository,
      assetName: caller.asset || defaultAsset(version, arch),
      source: "caller-pin",
    };
  }
  const digest = resolveToolDigest(snapshot, toolName, { target: `linux-${arch}` });
  return {
    version: digest.version,
    expectedSha: digest.sha256,
    repository: digest.repository || defaultRepository,
    assetName: digest.asset,
    source: "registry-digest",
  };
}

export function downloadGitHubReleaseAsset({
  toolName,
  repository,
  tag,
  assetName,
  expectedSha,
  archivePath,
  environment,
}) {
  const registry = (environment.NDDEV_CI_ARTIFACT_REGISTRY ?? "").replace(/\/+$/, "");
  console.log(`Fetching check tool ${repository}@${tag}: ${assetName}`);
  if (registry) {
    console.log("Using the configured artifact registry.");
    curlToFile(
      `${registry}/github-releases/sha256/${expectedSha}/${repository}/releases/download/${tag}/${assetName}`,
      archivePath,
      [],
      environment,
    );
  } else {
    curlToFile(
      `https://github.com/${repository}/releases/download/${tag}/${assetName}`,
      archivePath,
      [],
      environment,
    );
  }
  if (sha256File(archivePath) !== expectedSha) {
    throw new ActionError(`Downloaded ${toolName} archive differs from its SHA-256.`);
  }
}

export function installTarOrBinary({ toolName, archivePath, tarMember, stagingDir, targetPath, environment }) {
  if (!tarMember) {
    copyFileSync(archivePath, targetPath);
    chmodSync(targetPath, 0o755);
    return;
  }
  const dest = path.join(stagingDir, toolName);
  mkdirSync(dest, { recursive: true });
  const untar = spawnSync("tar", ["-xzf", archivePath, "-C", dest, tarMember], {
    env: environment,
    encoding: "utf8",
    timeout: 60000,
  });
  if (untar.error || untar.status !== 0) {
    throw new ActionError(`Could not extract ${toolName} from its archive.`);
  }
  copyFileSync(path.join(dest, tarMember), targetPath);
  chmodSync(targetPath, 0o755);
}

export function installHostedTool({
  toolName,
  defaultRepository,
  defaultAsset,
  tarMember,
  callerPins,
  snapshot,
  arch,
  binDir,
  stagingDir,
  archiveCache,
  environment,
}) {
  const chosen = resolveHostedToolSelection({
    toolName,
    defaultRepository,
    defaultAsset,
    callerPins,
      snapshot,
    arch,
  });
  const targetPath = path.join(binDir, toolName);
  if (existsSync(targetPath)) rmSync(targetPath, { force: true });
  const archivePath = path.join(archiveCache || stagingDir, `${toolName}-${chosen.expectedSha}.archive`);
  if (existsSync(archivePath) && sha256File(archivePath) !== chosen.expectedSha) {
    rmSync(archivePath, { force: true });
  }
  if (!existsSync(archivePath)) downloadGitHubReleaseAsset({
    toolName,
    repository: chosen.repository,
    tag: `v${chosen.version}`,
    assetName: chosen.assetName,
    expectedSha: chosen.expectedSha,
    archivePath,
    environment,
  });
  installTarOrBinary({
    toolName,
    archivePath,
    tarMember: typeof tarMember === "function" ? tarMember(chosen.version) : tarMember,
    stagingDir,
    targetPath,
    environment,
  });
  return chosen;
}

export function linkManagedTool(toolName, binDir, { environment, snapshot }) {
  const found = findManagedTool(toolName, { environment, snapshot });
  const linkPath = path.join(binDir, toolName);
  rmSync(linkPath, { force: true });
  symlinkSync(found.binary, linkPath);
  console.log(`Using preinstalled ${toolName}@${found.version} from tool cache.`);
  return found;
}

export function prepareLinuxTools(specs, {directory, purpose, rawPins, archiveCache}, environment) {
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch))
    throw new ActionError(`${purpose} requires a native Linux x64 or ARM64 runner.`);
  const temp = (environment.RUNNER_TEMP ?? "").trim();
  if (!path.isAbsolute(temp)) throw new ActionError(`${purpose} requires RUNNER_TEMP.`);
  const managed = managedRunner(environment.RUNNER_ENVIRONMENT, environment.INPUT_MANAGED);
  const snapshot = loadRegistrySource(environment, { managed });
  const binDir = path.join(temp, directory, "bin");
  mkdirSync(binDir, { recursive: true });
  const versions = {};
  if (managed) {
    for (const {name} of specs) versions[name] = linkManagedTool(name, binDir, {environment, snapshot}).version;
  } else {
    const callerPins = parseCallerPins(rawPins);
    if (archiveCache) mkdirSync(archiveCache, { recursive: true });
    const stagingDir = mkdtempSync(path.join(temp, "nddev-ci-tools-"));
    try {
      for (const { name, repository, asset, member } of specs) {
        versions[name] = installHostedTool({
          toolName: name, defaultRepository: repository, defaultAsset: asset, tarMember: member,
          callerPins, snapshot, arch: process.arch, binDir, stagingDir, archiveCache, environment,
        }).version;
      }
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
  return { binDir, versions };
}

export function runActionCli(metaUrl, fn, fallbackMessage = "") {
  if (!process.argv[1] || metaUrl !== pathToFileURL(path.resolve(process.argv[1])).href) return;
  try {
    fn();
  } catch (error) {
    const message = error instanceof ActionError || !fallbackMessage ? error.message : fallbackMessage;
    console.error(`::error::${message}`);
    process.exitCode = 1;
  }
}
