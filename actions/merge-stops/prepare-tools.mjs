import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { loadRegistrySource } from "../../lib/registry-resolve.mjs";
import { managedRunner } from "../../lib/runner-profile.mjs";
import { parseCallerPins, resolveHostedToolSelection, prepareLinuxTools, runActionCli } from "../../lib/tool-prepare.mjs";

const toolSpecs = Object.freeze({
  betterleaks: {
    repository: "betterleaks/betterleaks",
    asset: (v, a) => `betterleaks_${v}_linux_${a === "x64" ? "x64" : "arm64"}.tar.gz`,
    member: () => "betterleaks",
  },
  oasdiff: {
    repository: "oasdiff/oasdiff",
    asset: (v, a) => `oasdiff_${v}_linux_${a === "x64" ? "amd64" : "arm64"}.tar.gz`,
    member: () => "oasdiff",
  },
  poutine: {
    repository: "boostsecurityio/poutine",
    asset: (v, a) => `poutine_Linux_${a === "x64" ? "x86_64" : "arm64"}.tar.gz`,
    member: () => "poutine",
  },
  committed: {
    repository: "crate-ci/committed",
    asset: (v, a) => `committed-v${v}-${a === "x64" ? "x86_64" : "aarch64"}-unknown-linux-musl.tar.gz`,
    member: () => "./committed",
  },
  actionlint: {
    repository: "rhysd/actionlint",
    asset: (v, a) => `actionlint_${v}_linux_${a === "x64" ? "amd64" : "arm64"}.tar.gz`,
    member: () => "actionlint",
  },
  shellcheck: {
    repository: "koalaman/shellcheck",
    asset: (v, a) => `shellcheck-v${v}.linux.${a === "x64" ? "x86_64" : "aarch64"}.tar.gz`,
    member: (v) => `shellcheck-v${v}/shellcheck`,
  },
  jscpd: {
    repository: "kucherenko/jscpd",
    asset: (v, a) => `jscpd-linux-${a === "x64" ? "x64" : "arm64"}-musl.tar.gz`,
    member: () => "jscpd",
  },
  zizmor: {
    repository: "zizmorcore/zizmor",
    asset: (_v, a) => `zizmor-${a === "x64" ? "x86_64" : "aarch64"}-unknown-linux-gnu.tar.gz`,
    member: () => "zizmor",
  },
});

function selectedSpecs(environment) {
  const newClones = environment.NEW_CLONES === "true" || environment["INPUT_NEW-CLONES"] === "true";
  const needed = [
    ...(newClones ? ["jscpd"] : []),
    ...(environment.OPENAPI_SCHEMA ? ["oasdiff"] : []),
    "betterleaks",
    "poutine",
    "committed",
    "actionlint",
    "shellcheck",
    "zizmor",
  ];
  return needed.map((name) => ({name, ...toolSpecs[name]}));
}

export function mergeStopCacheKey(environment = process.env, arch = process.arch) {
  if (managedRunner(environment.RUNNER_ENVIRONMENT, environment.INPUT_MANAGED)) return "";
  const snapshot = loadRegistrySource(environment, { managed: false });
  const callerPins = parseCallerPins(environment.TOOL_PINS ?? environment["INPUT_TOOL-PINS"]);
  const selected = selectedSpecs(environment).map(({ name, repository, asset }) => {
    const { version, expectedSha } = resolveHostedToolSelection({
      toolName: name, defaultRepository: repository, defaultAsset: asset, callerPins, snapshot, arch,
    });
    return [name, version, expectedSha];
  });
  const digest = createHash("sha256").update(JSON.stringify(selected)).digest("hex");
  return `merge-stop-tools-v1-${process.platform}-${arch}-${digest}`;
}

export function prepareMergeStopTools(environment = process.env) {
  return prepareLinuxTools(selectedSpecs(environment), {
    directory: "nddev-ci",
    purpose: "Preparing merge-stop tools",
    rawPins: environment.TOOL_PINS ?? environment["INPUT_TOOL-PINS"],
    // Cache the pinned archives rather than trusting an independently cached executable.
    archiveCache: environment.MERGE_STOP_CACHE === "true"
      ? path.join(environment.RUNNER_TEMP, "nddev-ci", "merge-stop-archives") : undefined,
  }, environment);
}

runActionCli(import.meta.url, () => {
  if (process.argv[2] === "cache-key") {
    appendFileSync(process.env.GITHUB_OUTPUT, `cache-key=${mergeStopCacheKey()}\n`);
  } else {
    prepareMergeStopTools();
  }
});
