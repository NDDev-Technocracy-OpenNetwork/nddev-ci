// Prepares the pinned jscpd with the local tool's own preparation and runs the clone check on a
// real fixture repository: a copied block fails with its findings, a branch without one passes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { prepare } from "../tools/check-new-clones.mjs";
import { baseRepository, git, write } from "./git-fixture.mjs";

const tool = fileURLToPath(new URL("../tools/check-new-clones.mjs", import.meta.url));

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
      const repo = baseRepository("", { ".jscpd.json": '{"minTokens": 50, "minLines": 5}\n', "src/score.js": original },
        path.join(work, "repo"));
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
