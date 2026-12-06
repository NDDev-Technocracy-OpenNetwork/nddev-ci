import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = (action) => readFileSync(new URL(`../actions/${action}/action.yml`, import.meta.url), "utf8");

function enabled(action, target, context) {
  const step = source(action).split("\n    - name: ").find((block) => block.includes(`uses: $/actions/${target}\n`));
  assert.ok(step, `${action} must call ${target}`);
  assert.match(step, /working-directory: \$\{\{ inputs\.working-directory \}\}/);
  const condition = step.match(/^      if: (.+)$/m)?.[1];
  assert.ok(condition, `${target} needs a condition`);
  return runInNewContext(condition, context);
}

test("prepare selects managed caches, then independently gates uv and Gradle", () => {
  const env = {
    NDDEV_CI_ARTIFACT_REGISTRY: "https://cache.example",
    UV_CACHE_DIR: "/cache/uv",
    GRADLE_USER_HOME: "/cache/gradle",
  };
  const selected = (managed, environment, overrides = {}) => {
    const context = {
      inputs: { managed },
      runner: { environment },
      env: { ...env, ...overrides },
    };
    const active = enabled("prepare", "managed-caches", context);
    return [
      active && enabled("managed-caches", "uv-cache", context),
      active && enabled("managed-caches", "gradle-mirror", context),
    ];
  };
  assert.deepEqual(selected("true", "self-hosted"), [true, true]);
  assert.deepEqual(selected("false", "self-hosted"), [false, false]);
  assert.deepEqual(selected("false", "github-hosted"), [false, false]);
  assert.deepEqual(selected("true", "self-hosted", { NDDEV_CI_ARTIFACT_REGISTRY: "" }), [false, false]);
  assert.deepEqual(selected("true", "self-hosted", { GRADLE_USER_HOME: "" }), [true, false]);
  assert.deepEqual(selected("true", "self-hosted", { UV_CACHE_DIR: "" }), [false, true]);
  assert.deepEqual(selected("", "self-hosted"), [true, true]);
  assert.match(source("gradle-mirror"), /^  post: cleanup\.mjs$/m);
});
