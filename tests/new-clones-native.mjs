// Prepares the pinned jscpd with the local tool's own preparation and runs the clone check on a
// real fixture repository: a copied block fails with its findings, a branch without one passes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { prepare } from "../tools/check-new-clones.mjs";

const tool = fileURLToPath(new URL("../tools/check-new-clones.mjs", import.meta.url));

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

const body = Array.from({ length: 14 }, (_, index) =>
  `  const value${index} = input.items[${index}].weight * factor + offset - ${index};`).join("\n");
const original = `export function score(input, factor, offset) {\n${body}\n  return factor;\n}\n`;

test("the pinned jscpd finds a copied block on the branch and passes a branch without one",
  { skip: process.platform === "linux" && ["x64", "arm64"].includes(process.arch) ? false : "jscpd is pinned for Linux" },
  () => {
    const work = mkdtempSync(path.join(tmpdir(), "new-clones-native-"));
    try {
      const bin = path.join(work, "bin");
      prepare(process.env, bin);
      const jscpd = path.join(bin, "jscpd");
      const repo = path.join(work, "repo");
      mkdirSync(repo);
      git(repo, ["init", "-q", "-b", "dev"]);
      git(repo, ["config", "user.email", "ci@example.invalid"]);
      git(repo, ["config", "user.name", "ci"]);
      write(repo, { ".jscpd.json": '{"minTokens": 50, "minLines": 5}\n', "src/score.js": original });
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-qm", "base"]);
      const run = (...args) => spawnSync(process.execPath, [tool, "--base", "dev", "--jscpd", jscpd, ...args], { cwd: repo, encoding: "utf8" });

      git(repo, ["checkout", "-qb", "clean"]);
      write(repo, { "src/other.js": "export const other = (a, b) => a + b;\n" });
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-qm", "other"]);
      const clean = run("--commit", "HEAD");
      assert.equal(clean.status, 0, clean.stdout + clean.stderr);

      git(repo, ["checkout", "-qb", "copy", "dev"]);
      write(repo, { "src/copy.js": original.replace("score", "rescore") });
      const copied = run();
      assert.equal(copied.status, 1, copied.stdout + copied.stderr);
      const findings = copied.stdout.trim().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
      assert.ok(findings.length > 0, copied.stdout);
      for (const found of findings) {
        assert.deepEqual(Object.keys(found), ["first", "second"]);
        assert.deepEqual([found.first.name, found.second.name].sort(), ["src/copy.js", "src/score.js"]);
        for (const side of [found.first, found.second]) assert.deepEqual(Object.keys(side), ["name", "start", "end"]);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
