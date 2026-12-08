import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { collectActionCheckFiles, runWorkflows } from "../actions/merge-stops/run.mjs";
import {
  checkWorkflowActions,
  loadRegistrySnapshot,
  prepareActionFromRegistry,
  resolveAction,
} from "../lib/registry-resolve.mjs";

function writeSnapshot(dir, toml, commit = "d".repeat(40)) {
  const file = path.join(dir, "registry.json");
  writeFileSync(file, JSON.stringify({
    schema_version: 1,
    registry_commit: commit,
    technologies_toml: toml,
  }));
  return file;
}

test("action kind resolves commit SHAs, checks workflow uses and materializes pinned actions from snapshot", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "reg-action-"));
  try {
    // Create a real local Git repository fixture with two commits representing v1 and v2 of an action.
    const repoDir = path.join(root, "fixture-action");
    mkdirSync(repoDir, { recursive: true });
    const git = (...args) => execFileSync("git", [
      "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.test",
      "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null",
      ...args,
    ], { cwd: repoDir, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(path.join(repoDir, "action.yml"), "name: Fixture v1\n");
    git("add", ".");
    git("commit", "-qm", "feat: v1");
    const shaV1 = git("rev-parse", "HEAD");
    writeFileSync(path.join(repoDir, "action.yml"), "name: Fixture v2\n");
    git("add", ".");
    git("commit", "-qm", "feat: v2");
    const shaV2 = git("rev-parse", "HEAD");

    const toml = `
[technologies."actions/checkout"]
kind = "action"
lines = [{ version = "7.0.1", role = "latest", commit = "${shaV1}" }]

[technologies."actions/cache"]
kind = "action"
lines = [{ version = "6.1.0", role = "latest", commit = "${shaV2}" }]
`;
    const snapPath = writeSnapshot(root, toml);
    const snapshot = loadRegistrySnapshot({ NDDEV_CI_REGISTRY_SNAPSHOT: snapPath });

    // Subpath actions normalize to owner/repo and resolve exact commit SHA.
    const resolvedCache = resolveAction(snapshot, "actions/cache/restore");
    assert.equal(resolvedCache.commit, shaV2);
    assert.equal(resolvedCache.ref, `actions/cache/restore@${shaV2}`);
    assert.throws(() => resolveAction(snapshot, "actions/checkout", "0".repeat(40)), /outside the snapshot/);

    // Workflow checking validates external actions while ignoring local, $/ and reusable workflow calls.
    const checkOk = checkWorkflowActions(snapshot, [{
      path: ".github/workflows/ci.yml",
      content: [
        "jobs:",
        "  a:",
        "    uses: Example-Org/ci/.github/workflows/check.yml@" + shaV1,
        "  b:",
        "    steps:",
        `      - uses: actions/checkout@${shaV1}`,
        `      - uses: actions/cache/restore@${shaV2}`,
        "      - uses: $/actions/prepare",
        "      - uses: ./actions/local",
      ].join("\n"),
    }]);
    assert.equal(checkOk.violations.length, 0);
    assert.equal(checkOk.checked.length, 2);

    const checkBad = checkWorkflowActions(snapshot, [{
      path: ".github/workflows/bad.yml",
      content: [
        "steps:",
        "  - uses: actions/checkout@v7",
        `  - uses: actions/checkout@${"0".repeat(40)}`,
        `  - uses: unknown/action@${shaV1}`,
      ].join("\n"),
    }]);
    assert.equal(checkBad.violations.length, 3);
    assert.match(checkBad.violations[0].reason, /not a 40-character commit SHA/);
    assert.match(checkBad.violations[1].reason, /outside the snapshot/);
    assert.match(checkBad.violations[2].reason, /does not declare action/);

    // Materialize exact commit from snapshot without hardcoded SHAs.
    const dest = path.join(root, "staged-action");
    const installed = prepareActionFromRegistry(snapshot, "actions/checkout", dest, { sourceUrl: repoDir });
    assert.equal(installed.commit, shaV1);
    assert.equal(
      readFileSync(path.join(dest, "action.yml"), "utf8").replace(/\r\n/g, "\n"),
      "name: Fixture v1\n",
    );

    // Composite local actions in both action directories are collected alongside workflows.
    const repoTree = path.join(root, "repo-tree");
    mkdirSync(path.join(repoTree, ".github", "workflows"), { recursive: true });
    mkdirSync(path.join(repoTree, ".github", "actions", "helper"), { recursive: true });
    writeFileSync(
      path.join(repoTree, ".github", "workflows", "ci.yml"),
      `steps:\n  - uses: actions/checkout@${shaV1}\n`,
    );
    writeFileSync(
      path.join(repoTree, ".github", "actions", "helper", "action.yml"),
      `runs:\n  using: composite\n  steps:\n    - uses: actions/cache/restore@${shaV2}\n    - uses: actions/checkout@v7\n`,
    );
    mkdirSync(path.join(repoTree, "actions", "nested", "helper"), { recursive: true });
    writeFileSync(
      path.join(repoTree, "actions", "action.yml"),
      `runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@${shaV1}\n`,
    );
    writeFileSync(
      path.join(repoTree, "actions", "nested", "helper", "action.yaml"),
      `runs:\n  using: composite\n  steps:\n    - uses: actions/cache@v6\n`,
    );
    writeFileSync(path.join(repoTree, "actions", "nested", "settings.yml"), "uses: unknown/action@v1\n");
    const collected = collectActionCheckFiles(repoTree);
    assert.deepEqual(collected.map((entry) => entry.path), [
      ".github/workflows/ci.yml",
      ".github/actions/helper/action.yml",
      "actions/action.yml",
      "actions/nested/helper/action.yaml",
    ]);
    const compositeCheck = checkWorkflowActions(snapshot, collected);
    assert.equal(compositeCheck.checked.length, 3);
    assert.deepEqual(compositeCheck.violations.map((violation) => violation.path), [
      ".github/actions/helper/action.yml",
      "actions/nested/helper/action.yaml",
    ]);
    rmSync(path.join(repoTree, ".github"), { recursive: true });
    assert.deepEqual(collectActionCheckFiles(repoTree).map((entry) => entry.path), [
      "actions/action.yml",
      "actions/nested/helper/action.yaml",
    ]);
    const rootOnly = await runWorkflows({ cwd: repoTree, env: { NDDEV_CI_REGISTRY_SNAPSHOT: snapPath } });
    assert.equal(rootOnly.status, 1);
    assert.match(rootOnly.output, /::error::Registry action check \(actions\/nested\/helper\/action.yaml:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("library step actions require a full commit pin and a valid action subpath, not a snapshot entry", () => {
  const root = mkdtempSync(path.join(tmpdir(), "reg-library-action-"));
  try {
    const snapPath = writeSnapshot(root, `
[technologies."actions/checkout"]
kind = "action"
lines = [{ version = "7.0.1", role = "latest", commit = "${"a".repeat(40)}" }]
`);
    const snapshot = loadRegistrySnapshot({ NDDEV_CI_REGISTRY_SNAPSHOT: snapPath });
    const library = "NDDev-Technocracy-OpenNetwork/nddev-ci";
    const sha = "b".repeat(40);
    const check = (uses) => checkWorkflowActions(snapshot, [{
      path: ".github/workflows/ci.yml",
      content: `jobs:\n  check:\n    steps:\n      - uses: ${uses}\n`,
    }]);

    for (const subpath of ["telemetry", "image-builder", "sentry-release", "prepare", "nested/action"]) {
      assert.deepEqual(check(`${library}/actions/${subpath}@${sha}`), { checked: [], violations: [] });
    }
    for (const ref of ["v0.7.1", "main", sha.slice(1)]) {
      const { violations } = check(`${library}/actions/prepare@${ref}`);
      assert.equal(violations.length, 1);
      assert.equal(violations[0].reason, `Action pin ${ref} is not a 40-character commit SHA.`);
    }
    assert.equal(check(`${library}/actions/prepare`).violations[0].reason, "Action reference has no @commit pin.");

    for (const subpath of ["", "/actions", "/actions/", "/actions//prepare", "/actions/prepare/",
      "/actions/./prepare", "/actions/../x", "/actions/prepare/..", "/other/prepare"]) {
      const { violations } = check(`${library}${subpath}@${sha}`);
      assert.equal(violations.length, 1, subpath);
      assert.match(violations[0].reason, /does not declare action/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
