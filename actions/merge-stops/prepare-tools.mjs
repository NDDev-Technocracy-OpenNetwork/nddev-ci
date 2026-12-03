import { prepareLinuxTools, runActionCli } from "../../lib/tool-prepare.mjs";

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

export function prepareMergeStopTools(environment = process.env) {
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
  const specs = needed.map((name) => ({name, ...toolSpecs[name]}));
  return prepareLinuxTools(specs, {
    directory: "nddev-ci",
    purpose: "Preparing merge-stop tools",
    rawPins: environment.TOOL_PINS ?? environment["INPUT_TOOL-PINS"],
  }, environment);
}

runActionCli(import.meta.url, () => prepareMergeStopTools());
