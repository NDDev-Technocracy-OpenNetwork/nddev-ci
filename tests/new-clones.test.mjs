import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { compareClones } from "../lib/new-clones.mjs";
import { check, pinnedJscpdVersion, runCommand } from "../tools/check-new-clones.mjs";
import { baseRepository, git, write } from "./git-fixture.mjs";

// The stand-in jscpd is a Node script, so it runs through Node on every platform.
const run = (command, args, options) => command.endsWith(".mjs")
  ? runCommand(process.execPath, [command, ...args], options)
  : runCommand(command, args, options);

// A stand-in jscpd: it reports its version, records its arguments and the files it sees, and
// writes the report the test gives it.
function stub(dir, { version = pinnedJscpdVersion(), duplicates = [], status = 0 } = {}) {
  const file = path.join(dir, "jscpd-stub.mjs");
  writeFileSync(file, `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
appendFileSync(${JSON.stringify(path.join(dir, "calls.jsonl"))}, JSON.stringify({ args, copy: existsSync("src/copy.js") }) + "\\n");
writeFileSync(args[args.indexOf("--output") + 1] + "/jscpd-report.json", ${JSON.stringify(JSON.stringify({ duplicates }))});
process.exit(${status});
`);
  return file;
}

const calls = (dir) => existsSync(path.join(dir, "calls.jsonl"))
  ? readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];

// Runs `body(dir, tools, output)` in a repository whose dev branch has `base`, on a branch
// `change` from it, with a scratch directory for the stand-in.
async function withRepository(base, body) {
  const dir = baseRepository("new-clones-", base);
  const tools = mkdtempSync(path.join(tmpdir(), "new-clones-tools-"));
  git(dir, ["checkout", "-qb", "change"]);
  let output = "";
  try {
    await body(dir, tools, { write: (text) => { output += text; }, text: () => output });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  }
}

const clone = (isNew) => ({
  isNew,
  firstFile: { name: "src/copy.js", start: 1, end: 12, extra: "ignored" },
  secondFile: { name: "src/main.js", start: 3, end: 14 },
});
const finding = '{"first":{"name":"src/copy.js","start":1,"end":12},"second":{"name":"src/main.js","start":3,"end":14}}\n';
const policy = { ".jscpd.json": '{"minTokens": 50, "minLines": 5}\n', "src/main.js": "export const main = 1;\n" };

test("the shared comparison runs jscpd on the commit against its merge base and reports only new clones", () =>
  withRepository(policy, async (dir, tools) => {
    const mergeBase = git(dir, ["rev-parse", "dev"]);
    write(dir, { "src/copy.js": "copy\n" });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "copy"]);
    const result = await compareClones({
      cwd: dir, env: process.env, mergeBase, jscpd: stub(tools, { duplicates: [clone(true), clone(false)], status: 1 }),
      scratchDir: tools, capture: run,
    });
    assert.deepEqual(result, { policy: true, status: 1, output: finding });
    const [call] = calls(tools);
    assert.deepEqual(call.args.slice(0, 7), [".", "--config", call.args[2], "--baseline-from-ref", mergeBase, "--no-gitignore", "--fail-on-new-clones=0"]);
    assert.equal(readFileSync(call.args[2], "utf8"), policy[".jscpd.json"]);
    assert.equal(call.copy, true);
    assert.equal(git(dir, ["worktree", "list", "--porcelain"]).split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  }));

test("the local check reads the working tree, untracked files included, and leaves the index alone", () =>
  withRepository(policy, async (dir, tools, output) => {
    write(dir, { "src/copy.js": "copy\n" });
    const status = await check(["--base", "dev", "--jscpd", stub(tools, { duplicates: [clone(true)], status: 1 })],
      { cwd: dir, write: output.write, run });
    assert.equal(status, 1);
    assert.equal(output.text(), finding);
    assert.equal(calls(tools)[0].copy, true);
    assert.equal(calls(tools)[0].args[4], git(dir, ["rev-parse", "dev"]));
    assert.equal(git(dir, ["status", "--porcelain"]), "?? src/copy.js");
    assert.equal(git(dir, ["diff", "--cached", "--name-only"]), "");
  }));

test("a commit without new clones passes and a given commit is compared as it is", () =>
  withRepository(policy, async (dir, tools, output) => {
    write(dir, { "src/other.js": "export const other = 2;\n" });
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "other"]);
    write(dir, { "src/copy.js": "uncommitted\n" });
    const status = await check(["--base", "dev", "--commit", "HEAD", "--jscpd", stub(tools, { duplicates: [clone(false)] })],
      { cwd: dir, write: output.write, run });
    assert.equal(status, 0);
    assert.equal(output.text(), "");
    assert.equal(calls(tools)[0].copy, false);
  }));

test("a base without .jscpd.json leaves the check disabled without running jscpd", () =>
  withRepository({ "src/main.js": "export const main = 1;\n" }, async (dir, tools, output) => {
    const status = await check(["--base", "dev", "--jscpd", stub(tools)], { cwd: dir, write: output.write, run });
    assert.equal(status, 0);
    assert.match(output.text(), /^The clone stop is not enabled: dev has no \.jscpd\.json at the merge base [0-9a-f]{40}\.\n$/);
    assert.deepEqual(calls(tools), []);
  }));

test("a jscpd other than the pinned version is refused", () =>
  withRepository(policy, async (dir, tools) => {
    const options = { cwd: dir, write: () => {}, run };
    await assert.rejects(check(["--base", "dev", "--jscpd", stub(tools, { version: "0.0.1" })], options),
      new RegExp(`jscpd 0\\.0\\.1 differs from the pinned ${pinnedJscpdVersion().replaceAll(".", "\\.")}`));
    await assert.rejects(check(["--base", "dev", "--jscpd", path.join(tools, "missing")], options),
      /run "node tools\/check-new-clones\.mjs prepare"/);
    await assert.rejects(check(["--unknown", "x"], options), /Usage: check-new-clones\.mjs/);
    assert.deepEqual(calls(tools), []);
  }));
