import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parseNativeDeclaration, planNativeLeg } from "../lib/pr-check.mjs";

const root = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function write(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
}

// A repository whose HEAD is a proposed merge like refs/pull/N/merge: the base as first parent
// and the pull request's head as second.
function proposedMerge(base, change, removed = []) {
  const dir = mkdtempSync(path.join(tmpdir(), "native-plan-"));
  git(dir, ["init", "-q", "-b", "dev"]);
  git(dir, ["config", "user.email", "ci@example.invalid"]);
  git(dir, ["config", "user.name", "ci"]);
  write(dir, base);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-qb", "change"]);
  write(dir, change);
  for (const name of removed) git(dir, ["rm", "-q", name]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "change"]);
  git(dir, ["checkout", "-q", "dev"]);
  write(dir, { "base-only.txt": "moved on\n" });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base moves"]);
  git(dir, ["merge", "-q", "--no-ff", "-m", "merge", "change"]);
  return { dir, baseSha, merge: git(dir, ["rev-parse", "HEAD"]) };
}

const platformFile = {
  "src/net.rs": "#[cfg(target_os = \"macos\")]\nfn refused() {}\n\n#[cfg(test)]\nmod tests {}\n",
  "src/lib.rs": "pub mod net;\n",
  "README.md": "readme\n",
};

async function plan(environment, changed) {
  const dir = mkdtempSync(path.join(tmpdir(), "native-plan-out-"));
  const output = path.join(dir, "output");
  writeFileSync(output, "");
  try {
    const decision = await planNativeLeg({ GITHUB_OUTPUT: output, ...environment }, changed);
    return { decision, output: readFileSync(output, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const declared = { EVENT: "pull_request", NATIVE_PATHS: "**/*macos*\n**/platform/**\n", NATIVE_CONTENT: "cfg(target_os" };

test("a pull request plans its native leg only for a matching change", async () => {
  for (const [files, run, reason] of [
    [["src/platform/socket.rs"], true, "path-match"],
    [["apps/desktop/macos.rs", "README.md"], true, "path-match"],
    [["src/lib.rs", "README.md"], false, "no-match"],
    [[".github/workflows/ci.yml", "Cargo.lock"], false, "no-match"],
    [[], false, "empty-diff"],
    [null, true, "diff-unavailable"],
  ]) {
    const { decision, output } = await plan({ ...declared, NATIVE_CONTENT: "" }, async () => files);
    assert.equal(decision.run, run, JSON.stringify(files));
    assert.equal(output, `run=${run}\nreason=${reason}\n`);
  }
});

test("a declared lockfile or workflow glob is the only way such a change runs the leg", async () => {
  const { decision } = await plan({ EVENT: "pull_request", NATIVE_PATHS: "Cargo.lock\n.github/**" },
    async () => [".github/workflows/ci.yml"]);
  assert.deepEqual(decision, { run: true, reason: "path-match", file: ".github/workflows/ci.yml", match: ".github/**" });
});

test("other events and an empty declaration run the leg as before without reading the change", async () => {
  const unread = async () => assert.fail("the change must not be read");
  for (const event of ["push", "merge_group", "workflow_dispatch", "schedule"]) {
    const { decision, output } = await plan({ ...declared, EVENT: event }, unread);
    assert.equal(decision.run, true, event);
    assert.equal(output, "run=true\nreason=not-pull-request\n");
  }
  for (const [paths, content] of [[undefined, undefined], ["", ""], ["\n  \n", " "]]) {
    const { output } = await plan({ EVENT: "pull_request", NATIVE_PATHS: paths, NATIVE_CONTENT: content }, unread);
    assert.equal(output, "run=true\nreason=no-declaration\n");
  }
});

test("a whole changed file of the proposed merge matches a declared text", async () => {
  // The pull request adds only a test, in a file that already branches by platform.
  const matched = proposedMerge(platformFile, {
    "src/net.rs": `${platformFile["src/net.rs"]}#[test]\nfn refused_connection() {}\n`,
  });
  // A change elsewhere, while the base also moved: only the pull request's own files count.
  const other = proposedMerge(platformFile, { "src/lib.rs": "pub mod net;\npub mod more;\n" });
  // A deleted file matches by its path only.
  const removed = proposedMerge({ ...platformFile, "src/platform/old_macos.rs": "fn old() {}\n" }, {}, ["src/platform/old_macos.rs"]);
  try {
    const environment = (repo) => ({ ...declared, NATIVE_PATHS: "", NATIVE_ROOT: repo.dir, BASE_SHA: repo.baseSha, GITHUB_SHA: repo.merge });
    assert.deepEqual((await plan(environment(matched))).decision,
      { run: true, reason: "content-match", file: "src/net.rs", match: "cfg(target_os" });
    assert.deepEqual((await plan(environment(other))).decision, { run: false, reason: "no-match" });
    assert.deepEqual((await plan(environment(removed))).decision, { run: false, reason: "no-match" });
    assert.deepEqual((await plan({ ...environment(removed), NATIVE_PATHS: "**/*macos*" })).decision,
      { run: true, reason: "path-match", file: "src/platform/old_macos.rs", match: "**/*macos*" });
    // The event's base may lag the proposed merge; the merge's first parent still gives its change.
    assert.deepEqual((await plan({ ...environment(other), BASE_SHA: "0".repeat(40) })).decision,
      { run: false, reason: "no-match" });
  } finally {
    for (const repo of [matched, other, removed]) rmSync(repo.dir, { recursive: true, force: true });
  }
});

test("a malformed declaration fails the plan", async () => {
  for (const glob of ["/abs/**", "../outside/**", "src/../../x", "!src/**", "a\rb"]) {
    assert.throws(() => parseNativeDeclaration({ paths: glob }), /pull-request-paths/, glob);
    await assert.rejects(plan({ EVENT: "pull_request", NATIVE_PATHS: glob }, async () => []), /pull-request-paths/);
  }
  assert.throws(() => parseNativeDeclaration({ content: "a\0b" }), /pull-request-content/);
  assert.deepEqual(parseNativeDeclaration({ paths: " src\\platform\\** \n\n", content: "cfg(target_os\n" }),
    { globs: ["src/platform/**"], texts: ["cfg(target_os"] });
});

// The expressions recipe.yml gives its jobs, evaluated the way Actions does for these operators.
function expression(job, key) {
  const text = read(".github/workflows/recipe.yml").split(`\n  ${job}:\n`)[1].split(/\n  \S/)[0];
  const line = text.split("\n").find((entry) => entry.startsWith(`    ${key}: `));
  assert.ok(line, `${job} has no ${key}`);
  return line.slice(key.length + 6).replace(/^\$\{\{ ?| ?\}\}$/g, "")
    .replaceAll("inputs.pull-request-paths", "inputs['pull-request-paths']")
    .replaceAll("inputs.pull-request-content", "inputs['pull-request-content']");
}

function evaluate(source, context) {
  const js = source.replaceAll("!cancelled()", "!cancelled").replaceAll(" == ", " === ").replaceAll(" != ", " !== ");
  return new Function("github", "inputs", "needs", "cancelled", `return (${js});`)(
    context.github ?? {}, context.inputs ?? {}, context.needs ?? {}, context.cancelled ?? false);
}

test("recipe.yml plans a pull request's leg through native-plan and gates the recipe on its output", () => {
  const workflow = read(".github/workflows/recipe.yml");
  const action = read("actions/native-plan/action.yml");
  for (const name of ["pull-request-paths", "pull-request-content"]) {
    assert.match(workflow, new RegExp(`\\n      ${name}:\\n(?:        .+\\n)*?        default: ''\\n`));
    assert.match(action, new RegExp(`\\n  ${name}:\\n`));
    assert.match(workflow, new RegExp(`\\n          ${name}: \\$\\{\\{ inputs\\.${name} \\}\\}\\n`));
  }
  assert.match(workflow, /\n  plan:\n(?:    .+\n|\n)*?      - name: Plan the native leg\n        id: plan\n        uses: \$\/actions\/native-plan\n/);
  assert.match(workflow, /\n    outputs:\n      run: \$\{\{ steps\.plan\.outputs\.run \}\}\n/);
  assert.match(action, /\noutputs:\n  run:\n(?:    .+\n)*?    value: \$\{\{ steps\.plan\.outputs\.run \}\}\n/);
  assert.match(workflow, /\n  recipe:\n    needs: plan\n/);

  const planIf = expression("plan", "if");
  const recipeIf = expression("recipe", "if");
  const inputs = { "pull-request-paths": "**/*macos*", "pull-request-content": "" };
  for (const event of ["push", "merge_group", "workflow_dispatch", "schedule"]) {
    assert.equal(evaluate(planIf, { github: { event_name: event }, inputs }), false, event);
  }
  assert.equal(evaluate(planIf, { github: { event_name: "pull_request" }, inputs }), true);
  assert.equal(evaluate(planIf, { github: { event_name: "pull_request" }, inputs: { "pull-request-content": "cfg(target_os", "pull-request-paths": "" } }), true);
  assert.equal(evaluate(planIf, { github: { event_name: "pull_request" }, inputs: { "pull-request-paths": "", "pull-request-content": "" } }), false);

  // A skipped plan (other events, no declaration) runs the recipe exactly as before.
  for (const [result, run, expected] of [
    ["skipped", "", true], ["success", "true", true], ["success", "false", false], ["failure", "", false],
  ]) {
    assert.equal(evaluate(recipeIf, { needs: { plan: { result, outputs: { run } } } }), expected, `${result} ${run}`);
  }
  assert.equal(evaluate(recipeIf, { needs: { plan: { result: "skipped", outputs: {} } }, cancelled: true }), false);
});

test("the plan job of recipe.yml stays on a light Linux route whatever the recipe's platform", () => {
  const block = read(".github/workflows/recipe.yml").split("# runner-profile:plan\n    runs-on: >-\n")[1].split(/\n    \S/)[0];
  assert.doesNotMatch(block, /macos|windows|hosted-runner|(?<!event\.)inputs\.runner\b(?!-)|(?<!event\.)inputs\['runner-profile'\]/);
  assert.match(block, /'ubuntu-26\.04'/);
  assert.match(block, /inputs\['runner-light'\] \|\| vars\.NDDEV_CI_RUNNER_LIGHT \|\| vars\.NDDEV_CI_RUNNER/);
});
