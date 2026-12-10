import { spawnSync } from "node:child_process";
import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  fetchChangedFiles, isLockOrConfigPath, parseJsonSafe, readEventContext, writeActionOutputs,
} from "./step-receipts.mjs";

const BUILD_AND_CHECK_FILES = new Set([
  "Makefile", "GNUmakefile", "CMakeLists.txt", "CMakePresets.json", "meson.build", "build.rs",
  "gradle.properties", "gradle-wrapper.properties", "pom.xml", "build.xml", "go.work", "go.work.sum",
  "deno.json", "deno.jsonc", "deno.lock", "Gemfile", "Gemfile.lock", "Podfile", "Podfile.lock",
  "flake.nix", "shell.nix", "nextest.toml", "libs.versions.toml",
  ".dockerignore", ".npmrc", "pnpm-workspace.yaml", "Package.swift",
  "deny.toml", "rustfmt.toml", "clippy.toml", "ruff.toml", ".ruff.toml", ".jscpd.json",
  "pytest.ini", "mypy.ini", "pyrightconfig.json", ".pre-commit-config.yaml",
]);

function isCiInput(file) {
  const relative = file.replaceAll("\\", "/").replace(/^\.\//, "");
  const basename = path.posix.basename(relative);
  if (basename === "renovate.json" ||
      /^\.github\/(?:ISSUE_TEMPLATE(?:\/|\.|$)|PULL_REQUEST_TEMPLATE(?:\/|\.|$)|CODEOWNERS$)/i.test(relative)) {
    return false;
  }
  return relative.startsWith(".github/") || isLockOrConfigPath(relative)
    || /^(\.cargo|actions|ci|build|check|cmake|(?:scripts|tools)\/(ci|build|check))\//.test(relative)
    || BUILD_AND_CHECK_FILES.has(basename)
    || /^(Dockerfile|Containerfile)(\..+)?$|\.gradle(\.kts)?$|^(?:eslint|next|vite|astro|svelte|tailwind|postcss)\.config\./.test(basename)
    || /^requirements.*\.txt$|^compose.*\.ya?ml$|^build\.zig(?:\..+)?$/.test(basename);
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
  writeActionOutputs(environment.GITHUB_OUTPUT, {
    full: Boolean(reason), "check-kind": reason ? "full" : "short", "check-reason": reason || "ordinary-change",
  });
  console.log(reason ? `Pull request check: full (${reason}).` : "Pull request check: short.");
  return Boolean(reason);
}

// A caller's declaration of the changes that need its native leg on a pull request: path globs
// and literal texts, one per line. Blank lines are ignored; a malformed line fails the plan.
export function parseNativeDeclaration({ paths = "", content = "" } = {}) {
  const lines = (raw) => String(raw ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const globs = lines(paths);
  for (const glob of globs) {
    const plain = glob.replaceAll("\\", "/");
    if (glob.includes("\0") || glob.includes("\r") || plain.startsWith("/") || plain.startsWith("!") ||
        plain.split("/").includes("..")) {
      throw new Error(`pull-request-paths line "${glob}" must be a repository-relative glob.`);
    }
  }
  const texts = lines(content);
  if (texts.some((text) => text.includes("\0") || text.includes("\r"))) {
    throw new Error("pull-request-content lines must be plain text.");
  }
  return { globs: globs.map((glob) => glob.replaceAll("\\", "/")), texts };
}

function nativeBase(root, mergeSha, eventBase) {
  // The proposed merge's first parent is the base it was made against, so its diff is exactly
  // the pull request's change; the event's base is used when the merge is not checked out.
  const read = spawnSync("git", ["rev-list", "--parents", "-n", "1", "HEAD"], {
    cwd: root, encoding: "utf8", timeout: 15000,
  });
  const [head, first, second] = read.status === 0 ? read.stdout.trim().split(" ") : [];
  return head === mergeSha && first && second ? first : eventBase;
}

function containsText(root, file, texts) {
  const full = path.resolve(root, file);
  if (!full.startsWith(`${path.resolve(root)}${path.sep}`)) return false;
  let stat;
  try { stat = lstatSync(full); } catch { return false; }
  if (!stat.isFile()) return false;
  const bytes = readFileSync(full);
  return texts.find((text) => bytes.includes(text)) ?? null;
}

/**
 * Decide whether a pull request runs its native leg. Only a `pull_request` event with a
 * declaration is planned; every other event and an empty declaration run the leg as before.
 * An unreadable diff runs it; an empty diff skips it. A changed path matches a glob, or a changed
 * file of the proposed merge contains a declared text.
 */
export async function planNativeLeg(environment = process.env, changed = fetchChangedFiles) {
  const declaration = parseNativeDeclaration({
    paths: environment.NATIVE_PATHS, content: environment.NATIVE_CONTENT,
  });
  const { eventName, baseSha } = readEventContext(environment);
  const root = environment.NATIVE_ROOT || environment.GITHUB_WORKSPACE || process.cwd();
  let decision;
  if (eventName !== "pull_request") decision = { run: true, reason: "not-pull-request" };
  else if (declaration.globs.length === 0 && declaration.texts.length === 0) {
    decision = { run: true, reason: "no-declaration" };
  } else {
    const files = await changed({
      cwd: root,
      apiUrl: environment.GITHUB_API_URL,
      repository: environment.GITHUB_REPOSITORY,
      baseSha: nativeBase(root, environment.GITHUB_SHA, baseSha),
      headSha: environment.GITHUB_SHA,
      token: environment.GH_TOKEN,
    });
    if (files === null) decision = { run: true, reason: "diff-unavailable" };
    else if (files.length === 0) decision = { run: false, reason: "empty-diff" };
    else {
      decision = { run: false, reason: "no-match" };
      for (const file of files) {
        const name = file.replaceAll("\\", "/");
        const glob = declaration.globs.find((pattern) => path.posix.matchesGlob(name, pattern));
        if (glob) { decision = { run: true, reason: "path-match", file: name, match: glob }; break; }
      }
      if (!decision.run && declaration.texts.length > 0) {
        for (const file of files) {
          const text = containsText(root, file, declaration.texts);
          if (text) { decision = { run: true, reason: "content-match", file, match: text }; break; }
        }
      }
    }
  }
  writeActionOutputs(environment.GITHUB_OUTPUT, { run: decision.run, reason: decision.reason });
  const detail = decision.file ? `: ${decision.file} matches ${decision.match}` : "";
  const line = `Native leg: ${decision.run ? "run" : "skip"} (${decision.reason}${detail}).`;
  if (environment.GITHUB_STEP_SUMMARY) appendFileSync(environment.GITHUB_STEP_SUMMARY, `### ${line}\n`);
  console.log(line);
  return decision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await planPrCheck();
}
