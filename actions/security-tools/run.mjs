import { appendFileSync } from "node:fs";
import { prepareLinuxTools, runActionCli } from "../../lib/tool-prepare.mjs";

const scannerSpecs = Object.freeze([
  {
    name: "trufflehog",
    envVar: "TRUFFLEHOG_VERSION",
    repository: "trufflesecurity/trufflehog",
    asset: (v, a) => `trufflehog_${v}_linux_${a === "x64" ? "amd64" : "arm64"}.tar.gz`,
    member: "trufflehog",
  },
  {
    name: "kingfisher",
    envVar: "KINGFISHER_VERSION",
    repository: "mongodb/kingfisher",
    asset: (_v, a) => `kingfisher-linux-${a === "x64" ? "x64" : "arm64"}.tgz`,
    member: "kingfisher",
  },
  {
    name: "osv-scanner",
    envVar: "OSV_SCANNER_VERSION",
    repository: "google/osv-scanner",
    asset: (_v, a) => `osv-scanner_linux_${a === "x64" ? "amd64" : "arm64"}`,
    member: "",
  },
  {
    name: "syft",
    envVar: "SYFT_VERSION",
    repository: "anchore/syft",
    asset: (v, a) => `syft_${v}_linux_${a === "x64" ? "amd64" : "arm64"}.tar.gz`,
    member: "syft",
  },
  {
    name: "grype",
    envVar: "GRYPE_VERSION",
    repository: "anchore/grype",
    asset: (v, a) => `grype_${v}_linux_${a === "x64" ? "amd64" : "arm64"}.tar.gz`,
    member: "grype",
  },
  {
    name: "trivy",
    envVar: "TRIVY_VERSION",
    repository: "aquasecurity/trivy",
    asset: (v, a) => `trivy_${v}_Linux-${a === "x64" ? "64bit" : "ARM64"}.tar.gz`,
    member: "trivy",
  },
]);

export function prepareSecurityTools(environment = process.env) {
  const {binDir, versions} = prepareLinuxTools(scannerSpecs, {
    directory: "security",
    purpose: "The daily security scan",
    rawPins: environment["INPUT_TOOL-PINS"] ?? environment.TOOL_PINS,
  }, environment);
  if (environment.GITHUB_PATH) {
    appendFileSync(environment.GITHUB_PATH, `${binDir}\n`);
  }
  if (environment.GITHUB_ENV) {
    const exports = scannerSpecs.map(({name, envVar}) => `${envVar}=${versions[name]}`);
    appendFileSync(environment.GITHUB_ENV, `${exports.join("\n")}\n`);
  }
  return { binDir, versions };
}

runActionCli(import.meta.url, () => prepareSecurityTools());
