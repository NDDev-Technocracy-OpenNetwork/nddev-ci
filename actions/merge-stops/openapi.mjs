import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { checkedMergeBase } from "../../lib/dependency-source.mjs";

function git(cwd, env, args, maxBuffer) {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
    maxBuffer,
    timeout: 30_000,
  });
  if (result.error || result.status !== 0) throw new Error("Cannot read the exact OpenAPI schema objects.");
  return result.stdout;
}

function schemaBlob(cwd, env, revision, schema) {
  const entry = git(cwd, env, ["ls-tree", "--full-tree", revision, "--", schema], 8192).toString();
  const match = /^100(?:644|755) blob ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([^\n]+)\n$/.exec(entry);
  if (match?.[2] !== schema) throw new Error("OpenAPI schema must be a regular tracked file on both sides.");
  return match[1];
}

export function runOpenapi({ cwd, env, base, head, merge, schema, binDir, scratchDir, compare }) {
  const parts = schema.split("/");
  const extension = path.extname(schema);
  if (!parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && part !== "." && part !== "..")
      || ![".json", ".yaml", ".yml"].includes(extension)) {
    return { status: 1, output: "OpenAPI schema must be a repository-relative JSON or YAML file." };
  }

  let before;
  let after;
  try {
    const comparisonBase = checkedMergeBase(cwd, {
      base, head, merge, mergeGroup: env.GITHUB_EVENT_NAME === "merge_group",
    });
    const baseBlob = schemaBlob(cwd, env, comparisonBase, schema);
    const mergeBlob = schemaBlob(cwd, env, merge, schema);
    if (baseBlob === mergeBlob) return { status: 0, output: "The OpenAPI schema is unchanged." };
    before = path.join(scratchDir, `openapi-base${extension}`);
    after = path.join(scratchDir, `openapi-merge${extension}`);
    writeFileSync(before, git(cwd, env, ["cat-file", "blob", baseBlob], 16 * 1024 * 1024));
    writeFileSync(after, git(cwd, env, ["cat-file", "blob", mergeBlob], 16 * 1024 * 1024));
  } catch (error) {
    return { status: 1, output: error.message };
  }

  // The schema is untrusted input. Compare only the recorded files and ignore workspace config.
  const args = ["breaking", before, after, "--allow-external-refs=false", "--fail-on", "WARN", "--color", "never"];
  return compare(path.join(binDir, "oasdiff"), args, { cwd: scratchDir, env: { PATH: env.PATH } });
}
