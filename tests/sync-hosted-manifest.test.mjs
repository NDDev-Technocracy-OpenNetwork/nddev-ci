import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("sync exports Sentry CLI and --check rejects a stale hosted manifest without writing", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "hosted-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const folder of ["tools", "lib"]) mkdirSync(path.join(root, folder));
  for (const file of ["tools/sync-hosted-manifest.mjs", "lib/toml.mjs"])
    copyFileSync(new URL(`../${file}`, import.meta.url), path.join(root, file));

  const original = readFileSync(new URL("../hosted-manifest.json", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const manifest = JSON.parse(original);
  const registry = path.join(root, "technologies.toml");
  const output = path.join(root, "hosted-manifest.json");
  const sentry = manifest.technologies["sentry-cli"];
  const version = sentry.lines.find(({ role }) => role === "latest").version;
  const inline = (value) => `{ ${Object.entries(value).map(([key, field]) => `${key} = ${JSON.stringify(field)}`).join(", ")} }`;
  // Other public entries supply their version lines; existing digests are retained.
  const entries = Object.entries(manifest.technologies).map(([name, entry]) =>
    `[technologies.${JSON.stringify(name)}]\nkind = ${JSON.stringify(entry.kind)}\nsource = ${JSON.stringify(entry.source)}\nlines = [${entry.lines.map(inline).join(", ")}]\n`);
  entries.push(`[technologies."sentry-cli".digests.${JSON.stringify(version)}]\n` +
    Object.entries(sentry.digests[version]).map(([target, spec]) => `${target} = ${inline(spec)}`).join("\n"));
  writeFileSync(registry, entries.join("\n"));

  delete manifest.technologies["sentry-cli"];
  const stale = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(output, stale);
  const run = (...args) => {
    const result = spawnSync(process.execPath, [path.join(root, "tools/sync-hosted-manifest.mjs"), registry, ...args], { encoding: "utf8" });
    assert.ifError(result.error);
    return result;
  };
  const check = run("--check");
  assert.equal(check.status, 1);
  assert.match(check.stderr, /hosted-manifest.json differs/);
  assert.equal(readFileSync(output, "utf8"), stale);

  const sync = run();
  assert.equal(sync.status, 0, sync.stderr);
  assert.equal(readFileSync(output, "utf8"), original);
  const current = run("--check");
  assert.equal(current.status, 0, current.stderr);
  assert.equal(readFileSync(output, "utf8"), original);

  const windows = original.replaceAll("\n", "\r\n");
  writeFileSync(output, windows);
  const windowsCheck = run("--check");
  assert.equal(windowsCheck.status, 0, windowsCheck.stderr);
  assert.equal(readFileSync(output, "utf8"), windows);
});
