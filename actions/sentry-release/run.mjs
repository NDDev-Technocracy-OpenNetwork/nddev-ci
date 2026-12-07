import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { findManagedTool, loadRegistrySource, resolveTool, resolveToolDigest, githubReleaseAsset } from "../../lib/registry-resolve.mjs";
import { downloadAsset, ActionError } from "../../lib/release-asset.mjs";
import { managedRunner } from "../../lib/runner-profile.mjs";
import { parseCallerPins, resolvePinDigest } from "../../lib/tool-prepare.mjs";
import { cleanSentryEnvironment, executeReleasePlan, outputNames, releaseEnvironment, releaseGate, releasePlan, sentryInput } from "../../lib/sentry-release.mjs";

const tool = "sentry-cli";
const repository = "getsentry/sentry-cli";

function callerAsset(platform, arch) {
  const system = { linux: "Linux", darwin: "Darwin", win32: "Windows" }[platform];
  const cpu = { x64: "x86_64", arm64: "aarch64" }[arch];
  // Darwin's ARM64 asset uses arm64, not aarch64.
  if (!system || !cpu || (platform === "win32" && arch !== "x64"))
    throw new ActionError("Sentry CLI does not provide a binary for this runner.");
  return `sentry-cli-${system}-${platform === "darwin" && arch === "arm64" ? "arm64" : cpu}${platform === "win32" ? ".exe" : ""}`;
}

export function releaseToolSelection(snapshot, caller, platform = process.platform, arch = process.arch) {
  if (caller) {
    const { version, expectedSha } = resolvePinDigest(tool, caller, arch);
    if (snapshot?.technologies?.[tool]) resolveTool(snapshot, tool, version);
    return { version, repository, asset: callerAsset(platform, arch), sha256: expectedSha };
  }
  const pin = resolveToolDigest(snapshot, tool, { target: `${platform}-${arch}` });
  if (pin.repository !== repository) throw new ActionError("Unexpected Sentry CLI release source.");
  return pin;
}

async function prepareTool(environment, clean, managed, directory) {
  const snapshot = loadRegistrySource(environment, { managed }) ?? loadRegistrySource({});
  const caller = parseCallerPins(sentryInput(environment, "tool-pins"))[tool];
  // Managed binaries need an accepted exact version, not a digest for the executing architecture.
  if (managed) {
    const version = caller
      ? releaseToolSelection(snapshot, caller).version
      : resolveTool(snapshot, tool).version;
    return findManagedTool(tool, {
      environment: clean, snapshot: snapshot?.technologies?.[tool] ? snapshot : null, requestedVersion: version,
    });
  }
  const pin = releaseToolSelection(snapshot, caller);
  const binary = path.join(directory, process.platform === "win32" ? `${tool}.exe` : tool);
  // This upstream publishes bare version tags. The explicit tag also addresses the registry mirror.
  await downloadAsset(githubReleaseAsset(pin, pin.version), binary, undefined, clean.NDDEV_CI_ARTIFACT_REGISTRY);
  chmodSync(binary, 0o700);
  return { binary, version: pin.version };
}

function command(binary, args, environment, cwd) {
  return spawnSync(binary, args, {
    cwd, env: environment, encoding: "utf8", windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function escapeAnnotation(value) {
  return value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

export async function runSentryRelease(environment = process.env, { prepare = prepareTool, invoke = command } = {}) {
  const outputs = { skipped: "false", release: "", version: "", "proguard-uuids-path": "",
    ...Object.fromEntries(outputNames.map((name) => [name, "false"])) };
  let directory, status = 0;
  try {
    const reason = releaseGate(environment);
    if (reason) {
      outputs.skipped = "true";
      console.log(`::notice::${reason}`);
      return 0;
    }
    const token = sentryInput(environment, "auth-token");
    console.log(`::add-mask::${escapeAnnotation(token)}`);
    const steps = releasePlan(environment);
    const cwd = path.resolve(environment.GITHUB_WORKSPACE || process.cwd(), sentryInput(environment, "working-directory"));
    outputs.release = sentryInput(environment, "release");
    const managed = managedRunner(environment.RUNNER_ENVIRONMENT, sentryInput(environment, "managed"));
    if (!managed) {
      if (!path.isAbsolute(environment.RUNNER_TEMP ?? ""))
        throw new ActionError("Hosted Sentry CLI requires RUNNER_TEMP.");
      directory = mkdtempSync(path.join(environment.RUNNER_TEMP, "sentry-release-"));
    }
    const clean = cleanSentryEnvironment(environment);
    clean.SENTRY_DISABLE_UPDATE_CHECK = "1";
    clean.SENTRY_LOG_LEVEL = "error";
    const { binary, version } = await prepare(environment, clean, managed, directory);
    const probe = invoke(binary, ["--version"], clean, cwd);
    if (probe.error || probe.status !== 0 || probe.stdout?.trim() !== `${tool} ${version}`)
      throw new ActionError("Sentry CLI version differs from its pin.");
    outputs.version = version;
    const child = releaseEnvironment(environment);
    executeReleasePlan(steps, {
      invoke: (args) => {
        const result = invoke(binary, args, child, cwd);
        return !result.error && result.status === 0;
      },
      required: sentryInput(environment, "required", "true") !== "false",
      warn: (message) => console.log(`::warning::${message}`),
      outputs,
    });
  } catch (error) {
    // Unexpected errors can contain subprocess output or environment data. Never print them.
    const message = error instanceof ActionError ? error.message : "Sentry release could not complete.";
    const optional = sentryInput(environment, "required", "true") === "false";
    const token = sentryInput(environment, "auth-token");
    const safe = token ? message.replaceAll(token, "[masked]") : message;
    console.log(`::${optional ? "warning" : "error"}::${escapeAnnotation(safe)}`);
    status = optional ? 0 : 1;
  } finally {
    if (directory) rmSync(directory, { recursive: true, force: true });
    if (environment.GITHUB_OUTPUT) {
      appendFileSync(environment.GITHUB_OUTPUT, Object.entries(outputs)
        .map(([name, value]) => `${name}=${value}\n`).join(""));
    }
  }
  return status;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = await runSentryRelease();
