// The new-clones comparison shared by the merge stop and the local entry point: the compared
// commit, in a clean worktree, against its merge base under the base's committed .jscpd.json.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// The pinned jscpd release asset, for the merge stop's and the local tool's preparation.
export const jscpdSpec = Object.freeze({
  repository: "kucherenko/jscpd",
  asset: (v, a) => `jscpd-linux-${a === "x64" ? "x64" : "arm64"}-musl.tar.gz`,
  member: () => "jscpd",
});

const gitEnvironment = (env) => ({ ...env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" });

/** The base's committed .jscpd.json at the merge base, or null when the stop is not enabled. */
export function readClonePolicy(cwd, mergeBase, env = process.env) {
  const blob = spawnSync("git", ["cat-file", "blob", `${mergeBase}:.jscpd.json`], {
    cwd, env: gitEnvironment(env), encoding: "utf8",
  });
  return blob.status === 0 ? blob.stdout : null;
}

/**
 * Runs jscpd on `commit` with `--baseline-from-ref <mergeBase>` and reports each new clone as one
 * JSON line. `policy: false` means the merge base has no .jscpd.json. `capture(command, args,
 * {cwd, env})` resolves to `{status, output}`.
 */
export async function compareClones({ cwd, env, mergeBase, commit = "HEAD", jscpd, scratchDir, capture }) {
  const gitEnv = gitEnvironment(env);
  const cloneOut = mkdtempSync(path.join(scratchDir, "clones-"));
  const worktreeDir = path.join(cloneOut, "head");
  const policyFile = path.join(cloneOut, "policy.json");
  const policy = readClonePolicy(cwd, mergeBase, env);
  if (policy === null) return { policy: false, status: 0, output: "" };
  writeFileSync(policyFile, policy);
  const added = spawnSync("git", ["worktree", "add", "--detach", "--quiet", worktreeDir, commit], { cwd, env: gitEnv, encoding: "utf8" });
  if (added.status !== 0) {
    return { policy: true, status: 1, output: `${added.stderr || ""}::error::Could not prepare a clean worktree for clone detection.\n` };
  }
  let res;
  try {
    res = await capture(
      jscpd,
      [".", "--config", policyFile, "--baseline-from-ref", mergeBase, "--no-gitignore", "--fail-on-new-clones=0", "--reporters", "json", "--silent", "--output", cloneOut],
      { cwd: worktreeDir, env: gitEnv },
    );
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd, env: gitEnv, encoding: "utf8" });
  }
  const reportPath = path.join(cloneOut, "jscpd-report.json");
  if (!existsSync(reportPath)) {
    return { policy: true, status: 1, output: `${res.output}::error::The clone detector produced no report.\n` };
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const dupLines = [];
  for (const d of report.duplicates || []) {
    if (d.isNew) {
      dupLines.push(JSON.stringify({
        first: { name: d.firstFile.name, start: d.firstFile.start, end: d.firstFile.end },
        second: { name: d.secondFile.name, start: d.secondFile.start, end: d.secondFile.end },
      }));
    }
  }
  const outText = [res.output.trimEnd(), ...dupLines].filter(Boolean).join("\n");
  return { policy: true, status: res.status, output: outText ? `${outText}\n` : "" };
}
