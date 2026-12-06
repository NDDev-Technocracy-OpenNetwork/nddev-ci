import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanup, main } from "../actions/gradle-mirror/run.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "gradle-mirror-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "checkout");
  const wrapper = path.join(workspace, "android", "gradle", "wrapper", "gradle-wrapper.properties");
  const original = `distributionUrl=https\\://services.gradle.org/distributions/gradle-9.0-bin.zip\ndistributionSha256Sum=${"a".repeat(64)}\n`;
  mkdirSync(path.dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, original);
  const environment = {
    RUNNER_ENVIRONMENT: "self-hosted",
    RUNNER_TEMP: root,
    GITHUB_WORKSPACE: workspace,
    GITHUB_ENV: path.join(root, "env"),
    GITHUB_STATE: path.join(root, "state"),
    GRADLE_USER_HOME: path.join(root, "gradle-home"),
    NDDEV_CI_ARTIFACT_REGISTRY: "https://cache.example",
    "INPUT_WORKING-DIRECTORY": "android",
  };
  return { environment, wrapper, original };
}

test("managed Gradle mirror rewrites the selected wrapper and restores it in post", (t) => {
  const { environment, wrapper, original } = fixture(t);
  main(environment);
  assert.equal(readFileSync(wrapper, "utf8"), original.replace(
    "https\\://services.gradle.org/distributions/", "https\\://cache.example/gradle/distributions/"));
  const env = readFileSync(environment.GITHUB_ENV, "utf8");
  assert.match(env, /^NDDEV_GRADLE_MIRROR_URL=https:\/\/cache\.example$/m);
  assert.match(env, /^NDDEV_GRADLE_MIRROR_INIT=.+mirror\.gradle$/m);
  assert.ok(existsSync(path.join(environment.GRADLE_USER_HOME, "init.d", "nddev-ci-mirror.init.gradle")));
  const directory = readFileSync(environment.GITHUB_STATE, "utf8").trim().split("=")[1];
  cleanup({ ...environment, STATE_gradle_wrapper_directory: directory });
  assert.equal(readFileSync(wrapper, "utf8"), original);
  assert.ok(!existsSync(directory));
});

test("hosted, unconfigured and non-Gradle projects keep their original cache setup", (t) => {
  for (const override of [
    { RUNNER_ENVIRONMENT: "github-hosted" },
    { NDDEV_CI_ARTIFACT_REGISTRY: "" },
    { "INPUT_WORKING-DIRECTORY": "." },
  ]) {
    const { environment, wrapper, original } = fixture(t);
    const before = readdirSync(environment.RUNNER_TEMP);
    main({ ...environment, ...override });
    assert.equal(readFileSync(wrapper, "utf8"), original);
    assert.deepEqual(readdirSync(environment.RUNNER_TEMP), before);
  }
});
