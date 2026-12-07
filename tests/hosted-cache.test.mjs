import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const action = readFileSync(new URL("../actions/hosted-cache/action.yml", import.meta.url), "utf8");
const select = action.split("    - name: Select the caches of the lock files present\n")[1].split("\n    - name: ")[0];
const script = select.split("      run: |\n")[1].replace(/^ {8}/gm, "");
const linux = { skip: process.platform !== "linux" };

function run(prefix, event = "push") {
  const root = mkdtempSync(join(tmpdir(), "hosted-cache-"));
  try {
    for (const name of ["Cargo.lock", "package-lock.json", "output"])
      writeFileSync(join(root, name), "");
    const result = spawnSync("bash", ["-c", script], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH, HOME: root, PROJECT: ".", PREFIX: prefix,
        RUNNER_KIND: "github-hosted", MANAGED: "", EVENT: event, REF: "refs/heads/dev",
        RUNNER_OS: "Linux", GITHUB_OUTPUT: join(root, "output"),
      },
    });
    return { ...result, output: readFileSync(join(root, "output"), "utf8") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("an empty prefix leaves cache selection and write policy unchanged", linux, () => {
  for (const [event, write] of [["push", true], ["pull_request", false]]) {
    const result = run("", event);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.output, new RegExp(`^pfx=\\nwrite=${write}\\nrust=true\\nstores<<NDDEV_STORES\\n.*\\/\\.npm\\nNDDEV_STORES\\n$`));
  }
});

test("a valid prefix is preserved with exactly one separator", linux, () => {
  for (const prefix of ["project-a", "A_1.b", "x".repeat(64)]) {
    const result = run(prefix);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.output.startsWith(`pfx=${prefix}-\n`));
  }
});

test("invalid prefixes fail before any cache selection is emitted", linux, () => {
  for (const prefix of ["bad space", "-first", "a/b", "x".repeat(65)]) {
    const result = run(prefix);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /prefix-key must be/);
    assert.equal(result.output, "");
  }
});

test("both save and restore paths keep exactly the original keys for empty prefix", () => {
  const keys = action.match(/^ {8}(?:key|restore-keys): .+$/gm);
  assert.equal(keys.length, 4);
  const prefix = "${{ steps.select.outputs.pfx }}";
  const base = "nddev-packages-v1-";
  const platform = "${{ runner.os }}-${{ runner.arch }}-";
  const lockHash = "${{ hashFiles(format('{0}/bun.lock', inputs.working-directory), format('{0}/bun.lockb', inputs.working-directory), format('{0}/package-lock.json', inputs.working-directory), format('{0}/pnpm-lock.yaml', inputs.working-directory), format('{0}/uv.lock', inputs.working-directory)) }}";
  const original = [`        key: ${base}${platform}${lockHash}`, `        restore-keys: ${base}${platform}`];
  assert.deepEqual(keys, [...original, ...original].map(key => key.replace(base, base + prefix)));
  assert.deepEqual(keys.map(key => key.replace(prefix, "")), [...original, ...original]);
});
