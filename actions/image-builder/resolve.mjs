// Resolve and verify the image builder against the job's registry source.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import {
  checkImageReference,
  loadRegistrySource,
  resolveBuildkitImage,
  resolveToolchain,
} from "../../lib/registry-resolve.mjs";
import { ActionError } from "../../lib/release-asset.mjs";
import { runActionCli } from "../../lib/tool-prepare.mjs";

const buildxVersionPattern = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const buildkitImagePattern = /^[a-z0-9./_-]+:v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)@sha256:[0-9a-f]{64}$/;

export function resolveHostedImageBuilder(environment = process.env) {
  const snapshot = loadRegistrySource(environment);
  const explicitBuildx = (environment.INPUT_BUILDX_VERSION ?? "").trim();
  const explicitBuildkit = (environment.INPUT_BUILDKIT_IMAGE ?? "").trim();
  const buildxRaw = explicitBuildx || resolveToolchain(snapshot, "buildx").version;
  if (!buildxVersionPattern.test(buildxRaw)) {
    throw new ActionError(`Buildx version must be an exact semantic version: ${buildxRaw}.`);
  }
  const buildxVersion = buildxRaw.startsWith("v") ? buildxRaw : `v${buildxRaw}`;

  if (explicitBuildx) resolveToolchain(snapshot, "buildx", buildxVersion.slice(1));

  const buildkitImage = explicitBuildkit || resolveBuildkitImage(snapshot);
  if (!buildkitImagePattern.test(buildkitImage)) {
    throw new ActionError("BuildKit image must be pinned by exact version tag and @sha256 digest.");
  }

  if (explicitBuildkit) checkImageReference(snapshot, buildkitImage);
  return { buildxVersion, buildkitImage };
}

export function verifyManagedBuildx(environment = process.env) {
  const snapshot = loadRegistrySource(environment, { managed: true });
  if (!snapshot) return { checked: false };
  const result = spawnSync("docker", ["buildx", "version"], {
    env: environment,
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 65536,
  });
  if (result.error || result.status !== 0) {
    throw new ActionError("Could not read managed docker buildx version.");
  }
  const measured = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1];
  if (!measured) throw new ActionError("Managed docker buildx reported no semantic version.");
  resolveToolchain(snapshot, "buildx", measured);
  return { checked: true, version: measured };
}

export function main(mode = process.argv[2], environment = process.env) {
  if (mode === "managed") {
    const res = verifyManagedBuildx(environment);
    if (res.checked) console.log(`Verified managed buildx ${res.version} against registry snapshot.`);
    return res;
  }
  if (mode === "hosted") {
    const resolved = resolveHostedImageBuilder(environment);
    if (environment.GITHUB_OUTPUT) {
      appendFileSync(
        environment.GITHUB_OUTPUT,
        `buildx-version=${resolved.buildxVersion}\nbuildkit-image=${resolved.buildkitImage}\n`,
      );
    }
    return resolved;
  }
  throw new ActionError(`Unknown image-builder resolver mode: ${mode}`);
}

runActionCli(import.meta.url, () => main(), "Image builder resolution failed.");
