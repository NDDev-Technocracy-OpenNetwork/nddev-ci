import assert from "node:assert/strict";
import test from "node:test";

import {
  ReleaseError,
  artifactNames,
  checkFiles,
  checksums,
  compareReleaseVersions,
  isPrerelease,
  nextVersion,
  parsePrereleaseStage,
  parseReleaseVersion,
  parseVersion,
  previousReleaseTag,
  selectQualifiedRun,
} from "../lib/release.mjs";

const sha = "a".repeat(40);
const repository = "owner/project";
const where = { sha, repository, workflowPath: ".github/workflows/ci.yml", branch: "dev" };
const run = (fields) => ({
  id: 1,
  run_number: 10,
  run_attempt: 1,
  run_started_at: "2026-11-09T12:00:00Z",
  head_sha: sha,
  head_branch: "dev",
  event: "push",
  path: ".github/workflows/ci.yml",
  status: "completed",
  conclusion: "success",
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  ...fields,
});

test("versions have three plain numbers", () => {
  assert.deepEqual(parseVersion("1.20.3"), [1, 20, 3]);
  for (const text of ["1.2", "1.2.3.4", "01.2.3", "1.2.3-rc1", "v1.2.3", "", undefined])
    assert.equal(parseVersion(text), null, String(text));
});

test("an ordinary release raises the last number of the newest release", () => {
  const tags = ["v0.6.25", "v0.6.9", "v0.5.40", "history/44-x", "nddev-ci-v0.9.0", "vnext"];
  assert.equal(nextVersion({ tags, initial: "0.1.0" }), "0.6.26");
  assert.equal(nextVersion({ tags: [], initial: "0.6.26" }), "0.6.26");
  assert.equal(nextVersion({ tags: ["history/1"], initial: "1.0.0" }), "1.0.0");
});

test("automatic releases reach a minimum version once, then advance normally", () => {
  const minimumVersion = "0.7.0";
  for (const [tags, expected] of [
    [[], "0.7.0"],
    [["v0.6.216"], "0.7.0"],
    [["v0.7.0"], "0.7.1"],
    [["v0.7.3"], "0.7.4"],
    [["v1.0.0"], "1.0.1"],
    [["v0.7.0-rc.1"], "0.7.0"],
    [["v0.8.0-rc.1"], "0.8.0"],
  ]) assert.equal(nextVersion({tags, minimumVersion}), expected);
  assert.equal(nextVersion({tags: [], initial: "2.0.0", minimumVersion}), minimumVersion);
  assert.equal(nextVersion({tags: ["v0.7.3"], minimumVersion: "1.0.0"}), "1.0.0");
});

test("a minimum version refuses malformed inputs and conflicting release selections", () => {
  for (const minimumVersion of ["0.7", "00.7.0", "v0.7.0", "0.7.0-alpha.1", "0.7.0+build", " ", "0.7.0\n", "1000000000.0.0", null, ["0.7.0"]])
    assert.throws(() => nextVersion({tags: ["v1.0.0"], minimumVersion}), /minimum version/);
  const options = {tags: ["v0.6.216"], minimumVersion: "0.7.0"};
  assert.equal(nextVersion({...options, explicit: "0.7.0"}), "0.7.0");
  assert.equal(nextVersion({...options, explicit: "0.8.0"}), "0.8.0");
  assert.throws(() => nextVersion({...options, explicit: "0.6.217"}), /minimum version/);
  assert.throws(() => nextVersion({...options, prerelease: "0.8.0-alpha"}), /pre-release/);
});

test("a patch increment refuses the parser limit without changing the release line", () => {
  assert.equal(nextVersion({ tags: ["v1.2.999999998"] }), "1.2.999999999");
  assert.throws(() => nextVersion({ tags: ["v1.2.999999999"] }), ReleaseError);
});

test("a chosen version must be newer than every release", () => {
  const tags = ["v1.4.2"];
  assert.equal(nextVersion({ tags, explicit: "1.5.0" }), "1.5.0");
  assert.equal(nextVersion({ tags, explicit: "2.0.0" }), "2.0.0");
  for (const explicit of ["1.4.2", "1.4.1", "1.3.9", "1.5", "2.0.0-alpha.1"])
    assert.throws(() => nextVersion({ tags, explicit }), ReleaseError, explicit);
});

test("pre-release stages and versions follow SemVer 2.0.0 grammar and precedence", () => {
  assert.deepEqual(parsePrereleaseStage("2.0.0-alpha"), { major: 2, minor: 0, patch: 0, stage: "alpha", base: "2.0.0" });
  for (const bad of ["2.0.0", "2.0.0-alpha.1", "2.0.0-gamma", "v2.0.0-alpha", "02.0.0-beta", "", undefined])
    assert.equal(parsePrereleaseStage(bad), null, String(bad));

  const ordered = [
    "1.9.1", "2.0.0-alpha.1", "2.0.0-alpha.2", "2.0.0-alpha.10",
    "2.0.0-beta.1", "2.0.0-rc.1", "2.0.0", "2.0.1",
  ];
  for (let i = 0; i < ordered.length; i += 1) {
    const parsed = parseReleaseVersion(ordered[i]);
    assert.ok(parsed, ordered[i]);
    assert.equal(isPrerelease(ordered[i]), ordered[i].includes("-"));
    if (i > 0) {
      assert.equal(compareReleaseVersions(parseReleaseVersion(ordered[i - 1]), parsed), -1);
      assert.equal(compareReleaseVersions(parsed, parseReleaseVersion(ordered[i - 1])), 1);
    }
  }
  for (const bad of ["2.0.0-alpha.0", "2.0.0-alpha.01", "2.0.0-alpha", "2.0.0-gamma.1", "2.0.0-rc1", "2.0.0-alpha.1000000000"])
    assert.equal(parseReleaseVersion(bad), null, bad);
});

test("pre-release stages advance monotonically through alpha, beta, rc, final and patch", () => {
  const tags = ["v1.9.1"];
  const steps = [
    ["2.0.0-alpha", "2.0.0-alpha.1", "v1.9.1"],
    ["2.0.0-alpha", "2.0.0-alpha.2", "v2.0.0-alpha.1"],
    ["2.0.0-beta", "2.0.0-beta.1", "v2.0.0-alpha.2"],
    ["2.0.0-beta", "2.0.0-beta.2", "v2.0.0-beta.1"],
    ["2.0.0-rc", "2.0.0-rc.1", "v2.0.0-beta.2"],
    ["", "2.0.0", "v2.0.0-rc.1"],
    ["", "2.0.1", "v2.0.0"],
  ];
  for (const [prerelease, expected, previous] of steps) {
    assert.equal(nextVersion({ tags, prerelease, initial: "0.1.0" }), expected);
    assert.equal(previousReleaseTag(tags, expected), previous);
    tags.push(`v${expected}`);
  }
  assert.equal(nextVersion({ tags: [], prerelease: "2.0.0-alpha", initial: "0.1.0" }), "2.0.0-alpha.1");
  assert.equal(previousReleaseTag([], "2.0.0-alpha.1"), null);
  assert.equal(nextVersion({ tags: ["v2.0.0-alpha.9", "v2.0.0-alpha.10"], prerelease: "2.0.0-alpha" }), "2.0.0-alpha.11");
  assert.equal(nextVersion({ tags: ["v2.0.0-alpha.1"], prerelease: "2.0.0-rc" }), "2.0.0-rc.1");
});

test("pre-release regressions, bounds and explicit conflicts are refused", () => {
  for (const [tags, options] of [
    [["v2.0.0-beta.1"], { prerelease: "2.0.0-alpha" }],
    [["v2.0.0-rc.1"], { prerelease: "2.0.0-beta" }],
    [["v2.0.0"], { prerelease: "2.0.0-rc" }],
    [["v2.0.1"], { prerelease: "2.0.0-alpha" }],
    [["v2.0.0-alpha.999999999"], { prerelease: "2.0.0-alpha" }],
    [[], { prerelease: "2.0.0-gamma" }],
    [[], { prerelease: "2.0.0-alpha", explicit: "2.0.0" }],
  ])
    assert.throws(() => nextVersion({ tags, ...options }), ReleaseError, JSON.stringify(options));
});

test("the newest check of the exact commit qualifies it", () => {
  const selected = selectQualifiedRun([run({ id: 7 })], where);
  assert.equal(selected.state, "qualified");
  assert.equal(selected.run.id, 7);
  const rerun = selectQualifiedRun(
    [run({ id: 7, run_attempt: 1, conclusion: "failure" }), run({ id: 7, run_attempt: 2 })],
    where,
  );
  assert.equal(rerun.state, "qualified");
  assert.equal(rerun.run.run_attempt, 2);
});

test("an older green check never replaces a newer failed, cancelled or running one", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", null]) {
    const selected = selectQualifiedRun(
      [run({ id: 1, run_number: 10 }), run({ id: 2, run_number: 11, conclusion })],
      where,
    );
    assert.equal(selected.state, "failed", String(conclusion));
    assert.equal(selected.run.id, 2);
  }
  const pending = selectQualifiedRun(
    [run({ id: 1 }), run({ id: 2, run_number: 11, status: "in_progress", conclusion: null })],
    where,
  );
  assert.equal(pending.state, "pending");
});

test("other commits, branches, events, workflows and repositories never qualify", () => {
  const foreign = [
    run({ head_sha: "b".repeat(40) }),
    run({ head_branch: "main" }),
    run({ event: "workflow_dispatch" }),
    run({ event: "pull_request" }),
    run({ path: ".github/workflows/other.yml" }),
    run({ repository: { full_name: "other/project" } }),
    run({ head_repository: { full_name: "fork/project" } }),
  ].map((entry, index) => ({...entry, id: index + 1, run_number: index + 10}));
  assert.equal(selectQualifiedRun(foreign, where).state, "missing");
  assert.throws(() => selectQualifiedRun([], { ...where, sha: "abc" }), ReleaseError);
  assert.throws(() => selectQualifiedRun(new Array(101).fill(run({})), where), ReleaseError);
});

test("malformed newer evidence cannot fall back to an older successful run", () => {
  for (const fields of [{repository: null}, {id: undefined}, {run_number: "11"}, {run_attempt: 0},
    {run_started_at: "unknown"}, {status: "unknown", conclusion: null}])
    assert.throws(() => selectQualifiedRun([run({}), run({id: 2, run_number: 11, ...fields})], where), ReleaseError);
});

test("contradictory run ordering and repeated attempts cannot select a green record", () => {
  for (const next of [run({id: 2}), run({run_number: 11}), run({conclusion: "failure"})])
    assert.throws(() => selectQualifiedRun([run({}), next], where), /contradictory/);
});

test("artifact names are plain, bounded and unique", () => {
  assert.deepEqual(artifactNames("build\n  linux-x64 \n\n"), ["build", "linux-x64"]);
  for (const text of ["../build", "a b", "build\nbuild", ".hidden"])
    assert.throws(() => artifactNames(text), ReleaseError, text);
  assert.throws(() => artifactNames(Array.from({ length: 33 }, (_, i) => `a${i}`).join("\n")));
});

test("published files are plain, unique without case, bounded and summed", () => {
  const file = (name, size = 3) => ({ name, size, sha256: "c".repeat(64) });
  const files = checkFiles([file("tool-linux.tar.gz"), file("Tool.zip")]);
  assert.deepEqual(
    files.map((item) => item.name),
    ["Tool.zip", "tool-linux.tar.gz"],
  );
  assert.equal(
    checksums(files),
    `${"c".repeat(64)}  Tool.zip\n${"c".repeat(64)}  tool-linux.tar.gz\n`,
  );
  for (const bad of [
    [file("a"), file("A")],
    [file("SHA256SUMS")],
    [file("../a")],
    [file(".env")],
    [file("a", 0)],
    [{ name: "a", size: 1, sha256: "x" }],
  ])
    assert.throws(() => checkFiles(bad), ReleaseError);
});
