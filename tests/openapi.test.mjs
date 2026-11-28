import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runOpenapi } from "../actions/merge-stops/openapi.mjs";

test("OpenAPI compatibility uses the exact base and merged schema", async (t) => {
  const scratchDir = mkdtempSync(path.join(tmpdir(), "openapi-merge-stop-"));
  t.after(() => rmSync(scratchDir, { recursive: true, force: true }));
  const cwd = scratchDir;
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "base");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(path.join(cwd, "openapi.json"), "{\"old\":true}");
  git("add", "openapi.json");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-c", "proposal");
  writeFileSync(path.join(cwd, "openapi.json"), "{\"merged\":true}");
  git("commit", "-am", "proposal");
  const head = git("rev-parse", "HEAD");
  git("switch", "base");
  git("merge", "--no-ff", "--no-edit", "proposal");
  const merge = git("rev-parse", "HEAD");
  // The committed sides, rather than the mutable checkout, are the contract.
  writeFileSync(path.join(cwd, "openapi.json"), "{\"untracked-edit\":true}");
  const binDir = path.join(scratchDir, "verified");
  const args = {
    cwd, env: process.env, base, head, merge, schema: "openapi.json", binDir, scratchDir,
    compare(command, argv, options) {
      assert.equal(command, path.join(binDir, "oasdiff"));
      assert.equal(options.cwd, scratchDir);
      assert.equal(readFileSync(argv[1], "utf8"), "{\"old\":true}");
      assert.equal(readFileSync(argv[2], "utf8"), "{\"merged\":true}");
      assert.deepEqual(argv.slice(3), ["--allow-external-refs=false", "--fail-on", "WARN", "--color", "never"]);
      return { status: 1, output: "breaking" };
    },
  };
  assert.deepEqual(await runOpenapi(args), { status: 1, output: "breaking" });
  assert.equal(runOpenapi({ ...args, schema: "../openapi.json" }).status, 1);
  assert.equal(runOpenapi({ ...args, schema: "missing.json" }).status, 1);
});
