import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { compareClones } from "../lib/new-clones.mjs";
import { check, pinnedJscpdVersion } from "../tools/check-new-clones.mjs";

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

// A repository whose dev branch has the given files, and a branch `change` checked out from it.
function repository(base) {
  const dir = mkdtempSync(path.join(tmpdir(), "new-clones-"));
  git(dir, ["init", "-q", "-b", "dev"]);
  git(dir, ["config", "user.email", "ci@example.invalid"]);
  git(dir, ["config", "user.name", "ci"]);
  write(dir, base);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  git(dir, ["checkout", "-qb", "change"]);
  return dir;
}

// A stand-in jscpd: it reports its version, records its arguments and the files it sees, and
// writes the report the test gives it.
function stub(dir, { version = pinnedJscpdVersion(), duplicates = [], status = 0 } = {}) {
  const file = path.join(dir, "jscpd-stub.mjs");
  writeFileSync(file, `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
appendFileSync(${JSON.stringify(path.join(dir, "calls.jsonl"))}, JSON.stringify({ args, cwd: process.cwd(), copy: existsSync("src/copy.js") }) + "\\n");
writeFileSync(args[args.indexOf("--output") + 1] + "/jscpd-report.json", ${JSON.stringify(JSON.stringify({ duplicates }))});
process.exit(${status});
`, { mode: 0o755 });
  return file;
}

const calls = (dir) => existsSync(path.join(dir, "calls.jsonl"))
  ? readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];

const clone = (isNew) => ({
  isNew,
  firstFile: { name: "src/copy.js", start: 1, end: 12, extra: "ignored" },
  secondFile: { name: "src/main.js", start: 3, end: 14 },
});
const finding = '{"first":{"name":"src/copy.js","start":1,"end":12},"second":{"name":"src/main.js","start":3,"end":14}}\n';
const policy = { ".jscpd.json": '{"minTokens": 50, "minLines": 5}\n', "src/main.js": "export const main = 1;\n" };

test("the shared comparison runs jscpd on the commit against its merge base and reports only new clones", async () => {
  const dir = repository(policy);
  const tools = mkdtempSync(path.join(tmpdir(), "new-clones-tools-"));
  try {
    const mergeBase = git(dir, ["rev-parse", "dev"]);
    write(dir, { "src/copy.js": "copy\n" });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "copy"]);
    const capture = async (command, args, options) => {
      const result = spawnSync(command, args, { ...options, encoding: "utf8" });
      return { status: result.status, output: result.stdout + result.stderr };
    };
    const result = await compareClones({
      cwd: dir, env: process.env, mergeBase, jscpd: stub(tools, { duplicates: [clone(true), clone(false)], status: 1 }),
      scratchDir: tools, capture,
    });
    assert.deepEqual(result, { policy: true, status: 1, output: finding });
    const [call] = calls(tools);
    assert.deepEqual(call.args.slice(0, 7), [".", "--config", call.args[2], "--baseline-from-ref", mergeBase, "--no-gitignore", "--fail-on-new-clones=0"]);
    assert.equal(readFileSync(call.args[2], "utf8"), policy[".jscpd.json"]);
    assert.equal(call.copy, true);
    assert.equal(git(dir, ["worktree", "list", "--porcelain"]).split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  }
});

test("the local check reads the working tree, untracked files included, and leaves the index alone", async () => {
  const dir = repository(policy);
  const tools = mkdtempSync(path.join(tmpdir(), "new-clones-tools-"));
  try {
    write(dir, { "src/copy.js": "copy\n" });
    let output = "";
    const status = await check(["--base", "dev", "--jscpd", stub(tools, { duplicates: [clone(true)], status: 1 })],
      { cwd: dir, write: (text) => { output += text; } });
    assert.equal(status, 1);
    assert.equal(output, finding);
    assert.equal(calls(tools)[0].copy, true);
    assert.equal(calls(tools)[0].args[4], git(dir, ["rev-parse", "dev"]));
    assert.equal(git(dir, ["status", "--porcelain"]), "?? src/copy.js");
    assert.equal(git(dir, ["diff", "--cached", "--name-only"]), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  }
});

test("a commit without new clones passes and a given commit is compared as it is", async () => {
  const dir = repository(policy);
  const tools = mkdtempSync(path.join(tmpdir(), "new-clones-tools-"));
  try {
    write(dir, { "src/other.js": "export const other = 2;\n" });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "other"]);
    write(dir, { "src/copy.js": "uncommitted\n" });
    let output = "";
    const status = await check(["--base", "dev", "--commit", "HEAD", "--jscpd", stub(tools, { duplicates: [clone(false)] })],
      { cwd: dir, write: (text) => { output += text; } });
    assert.equal(status, 0);
    assert.equal(output, "");
    assert.equal(calls(tools)[0].copy, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  }
});

test("a base without .jscpd.json leaves the check disabled without running jscpd", async () => {
  const dir = repository({ "src/main.js": "export const main = 1;\n" });
  const tools = mkdtempSync(path.join(tmpdir(), "new-clones-tools-"));
  try {
    let output = "";
    const status = await check(["--base", "dev", "--jscpd", stub(tools)], { cwd: dir, write: (text) => { output += text; } });
    assert.equal(status, 0);
    assert.match(output, /^The clone stop is not enabled: dev has no \.jscpd\.json at the merge base [0-9a-f]{40}\.\n$/);
    assert.deepEqual(calls(tools), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  }
});

test("a jscpd other than the pinned version is refused", async () => {
  const dir = repository(policy);
  const tools = mkdtempSync(path.join(tmpdir(), "new-clones-tools-"));
  try {
    await assert.rejects(check(["--base", "dev", "--jscpd", stub(tools, { version: "0.0.1" })], { cwd: dir, write: () => {} }),
      new RegExp(`jscpd 0\\.0\\.1 differs from the pinned ${pinnedJscpdVersion().replaceAll(".", "\\.")}`));
    await assert.rejects(check(["--base", "dev", "--jscpd", path.join(tools, "missing")], { cwd: dir, write: () => {} }),
      /run "node tools\/check-new-clones\.mjs prepare"/);
    await assert.rejects(check(["--unknown", "x"], { cwd: dir }), /Usage: check-new-clones\.mjs/);
    assert.deepEqual(calls(tools), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  }
});
