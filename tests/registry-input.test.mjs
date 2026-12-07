import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main, snapshot } from "../actions/registry-input/run.mjs";

const commit = "a".repeat(40);
const body = Buffer.from(JSON.stringify({
  schema_version: 1,
  registry_commit: commit,
  technologies_toml: "[tool]\nversion = '1.0.0'\n",
}));
const parts = gzipSync(body).toString("base64");
const names = ["FIRST", "SECOND", "THIRD", "FOURTH", "FIFTH", "SIXTH", "SEVENTH", "EIGHTH"];
const input = {
  INPUT_COMMIT: commit,
  INPUT_SHA256: createHash("sha256").update(body).digest("hex"),
  INPUT_FIRST: parts.slice(0, 36),
  INPUT_SECOND: parts.slice(36),
};

function splitInput(encoded, count) {
  return Object.fromEntries(names.map((name, index) => [
    "INPUT_" + name,
    index < count ? encoded.slice(Math.floor(encoded.length * index / count), Math.floor(encoded.length * (index + 1) / count)) : "",
  ]));
}

test("four through eight contiguous fragments retain identical snapshot bytes", () => {
  for (let count = 4; count <= 8; count++) {
    assert.deepEqual(snapshot({ ...input, ...splitInput(parts, count) }), body, String(count));
  }
});

test("every missing fragment before the end is rejected, including a missing first fragment", () => {
  const full = { ...input, ...splitInput(parts, 8) };
  for (const name of names.slice(0, -1)) {
    assert.throws(() => snapshot({ ...full, ["INPUT_" + name]: "" }), /fragments have a gap/, name);
  }
  assert.throws(() => snapshot({ ...input, ...splitInput(parts, 4), INPUT_SIXTH: "a" }), /fragments have a gap/);
});

test("the expanded encoded and fragment size limits accept the same large snapshot", () => {
  const seed = Buffer.concat(Array.from({ length: 6000 }, (_, index) =>
    createHash("sha256").update(String(index)).digest()));
  const largeBody = Buffer.from(JSON.stringify({
    schema_version: 1,
    registry_commit: commit,
    technologies_toml: "# " + seed.toString("base64"),
  }));
  const encoded = gzipSync(largeBody).toString("base64");
  assert.ok(encoded.length > 184_000 && encoded.length <= 368_000);
  const identity = { INPUT_COMMIT: commit, INPUT_SHA256: createHash("sha256").update(largeBody).digest("hex") };
  assert.deepEqual(snapshot({ ...identity, INPUT_ENCODED: encoded }), largeBody);
  assert.deepEqual(snapshot({ ...identity, ...splitInput(encoded, 8) }), largeBody);
  assert.throws(() => snapshot({ ...identity, INPUT_ENCODED: "A".repeat(368_001) }), /oversized/);
  assert.throws(() => snapshot({ ...identity, ...splitInput(encoded, 8), INPUT_EIGHTH: "A".repeat(46_001) }), /oversized/);
});

test("a prepared input retains its bytes and stays in the job's directory", () => {
  const temp = mkdtempSync(join(tmpdir(), "registry-input-test-"));
  try {
    const env = join(temp, "env");
    const state = join(temp, "state");
    main({ ...input, RUNNER_TEMP: temp, GITHUB_ENV: env, GITHUB_STATE: state });
    const directory = readFileSync(state, "utf8").trim().split("=")[1];
    const path = join(directory, "registry.json");
    assert.equal(readFileSync(env, "utf8"), "NDDEV_CI_REGISTRY_SNAPSHOT=" + path + "\n");
    assert.deepEqual(readFileSync(path), body);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o400);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("a missing or substituted input fails before publication", () => {
  assert.throws(() => snapshot({ ...input, INPUT_FIRST: "", INPUT_SECOND: "" }), /missing or oversized/);
  assert.throws(() => snapshot({ ...input, INPUT_FIRST: input.INPUT_FIRST + "!" }), /encoding/);
  assert.throws(() => snapshot({ ...input, INPUT_SHA256: "0".repeat(64) }), /digest/);
  assert.throws(() => snapshot({ ...input, INPUT_COMMIT: "0".repeat(40) }), /selected source/);
});
