// Git fixture repositories for tests that read a real history.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

export function write(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
}

/** A new repository whose `dev` branch has one commit with `files`. */
export function baseRepository(prefix, files, dir = mkdtempSync(path.join(tmpdir(), prefix))) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "dev"]);
  git(dir, ["config", "user.email", "ci@example.invalid"]);
  git(dir, ["config", "user.name", "ci"]);
  write(dir, files);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return dir;
}
