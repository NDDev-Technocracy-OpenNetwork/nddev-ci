import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const action = readFileSync(new URL("../actions/image-cache/action.yml", import.meta.url), "utf8");
const script = action.split("      run: | # zizmor: ignore[github-env]\n")[1].replace(/^ {8}/gm, "");
const linux = { skip: process.platform !== "linux" };

function run(overrides = {}) {
  using root = mkdtempDisposableSync(join(tmpdir(), "image-cache-"));
  const output = join(root.path, "env");
  writeFileSync(output, "");
  const result = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, GITHUB_ENV: output, RUNNER_ENVIRONMENT: "github-hosted",
      SCOPE: "", ENABLED: "", EVENT: "push", WORKFLOW: "CI", JOB: "recipe",
      ...overrides,
    },
  });
  return { ...result, output: readFileSync(output, "utf8") };
}

const variable = "NDDEV_CI_IMAGE_BUILD_FLAGS";
const importCache = scope => `--cache-from type=gha,scope=recipe-${scope}`;
const exportCache = scope => `--cache-to type=gha,mode=max,compression=zstd,compression-level=3,ignore-error=true,scope=recipe-${scope}`;

test("hosted pushes append both cache flags and preserve existing build flags", linux, () => {
  const result = run({ SCOPE: "Web.X64", [variable]: "--build-arg FLAVOR=release" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `${variable}=--build-arg FLAVOR=release ${importCache("web.x64")} ${exportCache("web.x64")}\n`);
});

test("hosted pull requests use the default scope for cache reads only", linux, () => {
  const result = run({ EVENT: "pull_request" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, `${variable}=${importCache("ci-recipe")}\n`);
});

test("managed and disabled jobs leave the environment untouched", linux, () => {
  for (const overrides of [{ RUNNER_ENVIRONMENT: "self-hosted" }, { ENABLED: "false" }]) {
    const result = run({ SCOPE: "invalid scope", ...overrides });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.output, "");
  }
});

test("scopes must be 1-63 plain characters after lowercasing", linux, () => {
  for (const scope of ["bad space", "-first", "a/b", "x".repeat(64)]) {
    const result = run({ SCOPE: scope });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^::error::image-cache scope must be/);
    assert.equal(result.output, "");
  }
  const valid = run({ SCOPE: "X".repeat(63), EVENT: "pull_request" });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.output, `${variable}=${importCache("x".repeat(63))}\n`);
});

test("replaying the same scope does not duplicate flags or block a distinct scope", linux, () => {
  for (const event of ["push", "pull_request"]) {
    const initial = run({ EVENT: event, SCOPE: "app-extra" });
    assert.equal(initial.status, 0, initial.stderr);
    const existing = initial.output.trimEnd().slice(variable.length + 1);
    const replay = run({ EVENT: event, SCOPE: "APP-EXTRA", [variable]: existing });
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(replay.output, "");
    const other = run({ EVENT: event, SCOPE: "app", [variable]: existing });
    assert.equal(other.status, 0, other.stderr);
    assert.ok(other.output.startsWith(`${variable}=${existing} ${importCache("app")}`));
  }
});

test("recipe wires the hosted cache only for image jobs after dependency preparation", () => {
  assert.match(action, /if: runner\.environment == 'github-hosted' && inputs\.enabled != 'false'/);
  const workflow = readFileSync(new URL("../.github/workflows/recipe.yml", import.meta.url), "utf8");
  assert.match(workflow, /image-cache-scope:\n[^\n]+\n        type: string\n        default: ''/);
  const steps = workflow.split("      - name: Prepare only the declared dependencies\n")[1];
  assert.match(steps, /\n      - name: Hosted image cache\n        if: inputs\.images\n        uses: \$\/actions\/image-cache\n        with:\n          scope: \$\{\{ inputs\.image-cache-scope \}\}\n\n      - name: Run the project command/);
});
