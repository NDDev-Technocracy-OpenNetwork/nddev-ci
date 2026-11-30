import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  fetchChangedFiles, isLockOrConfigPath, parseJsonSafe, readEventContext, writeActionOutputs,
} from "./step-receipts.mjs";

const BUILD_AND_CHECK_FILES = new Set([
  "Makefile", "GNUmakefile", "CMakeLists.txt", "CMakePresets.json", "meson.build", "build.rs",
  "gradle.properties", "gradle-wrapper.properties", "pom.xml", "build.xml", "go.work", "go.work.sum",
  "deno.json", "deno.jsonc", "deno.lock", "Gemfile", "Gemfile.lock", "Podfile", "Podfile.lock",
  "flake.nix", "shell.nix", "nextest.toml",
  "deny.toml", "rustfmt.toml", "clippy.toml", "ruff.toml", ".ruff.toml", ".jscpd.json",
  "pytest.ini", "mypy.ini", "pyrightconfig.json", ".pre-commit-config.yaml",
]);

function isCiInput(file) {
  const relative = file.replaceAll("\\", "/");
  const basename = path.posix.basename(relative);
  return relative.startsWith(".github/") || isLockOrConfigPath(relative)
    || /^(\.cargo|actions|ci|build|check|cmake|(?:scripts|tools)\/(ci|build|check))\//.test(relative)
    || BUILD_AND_CHECK_FILES.has(basename)
    || /^(Dockerfile|Containerfile)(\..+)?$|\.gradle(\.kts)?$|^eslint\.config\./.test(basename);
}

export function fullPrCheck(partRaw) {
  const part = parseJsonSafe(partRaw, []);
  return Array.isArray(part) && part.length === 1 && part[0] === "verify";
}

export async function planPrCheck(environment = process.env, changed = fetchChangedFiles) {
  const { baseSha } = readEventContext(environment);
  const files = await changed({
    cwd: environment.GITHUB_WORKSPACE || process.cwd(),
    apiUrl: environment.GITHUB_API_URL,
    repository: environment.GITHUB_REPOSITORY,
    baseSha,
    headSha: environment.GITHUB_SHA,
    token: environment.GH_TOKEN,
  });
  const reason = files === null ? "diff-unavailable" : files.some(isCiInput) ? "ci-inputs" : "";
  writeActionOutputs(environment.GITHUB_OUTPUT, { full: Boolean(reason) });
  console.log(reason ? `Pull request check: full (${reason}).` : "Pull request check: short.");
  return Boolean(reason);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await planPrCheck();
}
