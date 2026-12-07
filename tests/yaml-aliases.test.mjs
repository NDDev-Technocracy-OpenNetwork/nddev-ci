import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const checker = fileURLToPath(new URL("../tools/check-yaml-aliases.rb", import.meta.url));

function check(files) {
  const cwd = mkdtempSync(path.join(tmpdir(), "yaml-aliases-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), content);
    }
    assert.equal(spawnSync("git", ["add", "--", Object.keys(files)[0]], { cwd }).status, 0);
    const result = spawnSync("ruby", [checker], { cwd, encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("literal strings, comments and block scalar scripts are not YAML aliases", () => {
  const result = check({
    ".github/workflows/ci.yml": "name: 'literal &anchor *alias' # &comment\nrun: |\n  echo *glob & background\n  <<: *text\n",
    "actions/prepare/action.yaml": 'name: "literal *alias"\n',
    "other.yaml": "anchor: &ignored value\n",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("workflow and action YAML reject syntax anchors, aliases and merge aliases", () => {
  const result = check({
    ".github/workflows/ci.yml": "name: &anchor example\n",
    ".github/actions/local/step.yaml": "name: *alias\n",
    "actions/prepare/action.yml": "defaults: &defaults {a: b}\nconfig: {<<: *defaults}\n",
    "nested/action.yaml": "name: &other example\n",
    "examples/ci.yml": "name: *sample\n",
  });
  assert.equal(result.status, 1);
  for (const diagnostic of [
    /\.github\/workflows\/ci\.yml:1:\d+: YAML anchor/,
    /\.github\/actions\/local\/step\.yaml:1:\d+: YAML alias/,
    /actions\/prepare\/action\.yml:1:\d+: YAML anchor/,
    /actions\/prepare\/action\.yml:2:\d+: YAML alias/,
    /nested\/action\.yaml:1:\d+: YAML anchor/,
    /examples\/ci\.yml:1:\d+: YAML alias/,
  ]) assert.match(result.stderr, diagnostic);
});
