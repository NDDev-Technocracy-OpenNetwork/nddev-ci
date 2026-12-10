import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const checker = fileURLToPath(new URL("../tools/check-yaml-aliases.mjs", import.meta.url));

// Runs the check in a new repository; the first file is tracked, the rest are untracked.
function check(files) {
  const cwd = mkdtempSync(path.join(tmpdir(), "yaml-aliases-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      writeFileSync(path.join(cwd, file), content);
    }
    assert.equal(spawnSync("git", ["add", "--", Object.keys(files)[0]], { cwd }).status, 0);
    const result = spawnSync(process.execPath, [checker], { cwd, encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("literal strings, comments and block scalar scripts are not YAML aliases", () => {
  const result = check({
    ".github/workflows/ci.yml": [
      "name: 'literal &anchor *alias' # &comment",
      "on:",
      "  push:",
      "    paths: [src/**/*.rs, 'docs/*.md', \"*.toml\"]",
      "env:",
      "  PRODUCT: a*b & c",
      "  QUOTED: 'it''s *not an alias'",
      "  ESCAPED: \"say \\\"*x\\\" & go\"",
      "  FOLDED: >-",
      "    *folded &text",
      "  WRAPPED: first line",
      "    *continues the plain scalar",
      "  MULTI: 'first",
      "    *second line of a quoted scalar'",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-26.04",
      "    steps:",
      "      - run: |",
      "          echo *glob & background",
      "          <<: *text",
      "",
      "          # &comment-like line inside the script",
      "      - run: echo done # *comment",
      "      - name: hash#inside",
      "",
    ].join("\n"),
    "actions/prepare/action.yaml": 'name: "literal *alias"\ndescription: |2\n    &indented\n',
    "other.yaml": "anchor: &ignored value\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
});

test("workflow and action YAML reject syntax anchors, aliases and merge aliases", () => {
  const result = check({
    ".github/workflows/ci.yml": "name: &anchor example\njobs:\n  a:\n    steps:\n      - &step {run: x}\n      - *step\n",
    ".github/actions/local/step.yaml": "name: *alias\n",
    "actions/prepare/action.yml": "defaults: &defaults {a: b}\nconfig: {<<: *defaults}\n",
    "nested/action.yaml": "name: !!str &other example\n",
    "examples/ci.yml": "list: [a, *sample]\n",
  });
  assert.equal(result.status, 1);
  for (const diagnostic of [
    ".github/workflows/ci.yml:1:7: YAML anchor is not allowed",
    ".github/workflows/ci.yml:5:9: YAML anchor is not allowed",
    ".github/workflows/ci.yml:6:9: YAML alias is not allowed",
    ".github/actions/local/step.yaml:1:7: YAML alias is not allowed",
    "actions/prepare/action.yml:1:11: YAML anchor is not allowed",
    "actions/prepare/action.yml:2:14: YAML alias is not allowed",
    "nested/action.yaml:1:13: YAML anchor is not allowed",
    "examples/ci.yml:1:11: YAML alias is not allowed",
  ]) assert.ok(result.stderr.includes(diagnostic), `${diagnostic}\n${result.stderr}`);
  assert.equal(result.stderr.trim().split("\n").length, 8, result.stderr);
});

test("invalid YAML in a checked file is reported", () => {
  for (const [content, reason] of [
    ["name: \"unterminated\non: push\n", /ci\.yml:1:7: YAML syntax error: unterminated quoted scalar/],
    ["on: [push, pull_request\njobs: {}\n", /ci\.yml:1:5: YAML syntax error: unclosed flow collection/],
    ["on: [push]]\n", /ci\.yml:1:11: YAML syntax error: unexpected closing bracket/],
    ["jobs:\n\tbuild: {}\n", /ci\.yml:2:1: YAML syntax error: tab in indentation/],
    ["run: echo a: b\n", /ci\.yml:1:12: YAML syntax error: mapping values are not allowed here/],
    ["name: & example\n", /ci\.yml:1:7: YAML syntax error: anchor without a name/],
  ]) {
    const result = check({ ".github/workflows/ci.yml": content });
    assert.equal(result.status, 1, content);
    assert.match(result.stderr, reason);
  }
});

test("only workflow, action and example YAML is read", () => {
  const result = check({
    "docs/sample.yml": "name: *alias\n",
    ".github/dependabot.yml": "name: *alias\n",
    "examples/notes.txt": "name: *alias\n",
    "nested/examples/ci.yml": "name: *alias\n",
  });
  assert.equal(result.status, 0, result.stderr);
});
