import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runMergeStops, startInlineStops, joinInlineStops } from "../actions/merge-stops/run.mjs";

test("merge-stops runner executes independent checks concurrently, preserves summaries and separates hints from stops", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "merge-stops-runner-"));
  try {
    const summary = path.join(root, "summary.md");
    const output = path.join(root, "output.txt");
    writeFileSync(summary, "");
    writeFileSync(output, "");

    let active = 0;
    let peak = 0;
    const delayed = (name, projectStop, status, ms, extraSummary = "") => ({
      name,
      projectStop,
      summaryFile: extraSummary ? path.join(root, `${name.replace(/\W+/g, "-")}.md`) : "",
      async run() {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, ms));
        active -= 1;
        if (extraSummary) writeFileSync(this.summaryFile, extraSummary);
        return { status, output: `${name} ran\n` };
      },
    });

    // Hint failure must not fail the run or set failure-layer=project.
    const hintOnly = await runMergeStops(
      { GITHUB_WORKSPACE: root, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output },
      {
        customChecks: [
          delayed("Stop A", true, 0, 40, "## Dependency comparison\n"),
          delayed("Stop B", true, 0, 40),
          delayed("Hint C", false, 1, 40),
        ],
      },
    );
    assert.equal(hintOnly, 0);
    assert.ok(peak >= 2, `expected concurrent checks, peak=${peak}`);
    assert.equal(readFileSync(output, "utf8"), "");
    assert.match(readFileSync(summary, "utf8"), /## Dependency comparison/);

    // Project stop failure must fail the run and record failure-layer=project and failure-reason.
    writeFileSync(output, "");
    const failed = await runMergeStops(
      { GITHUB_WORKSPACE: root, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output },
      {
        customChecks: [
          delayed("Stop Pass", true, 0, 10),
          delayed("Stop Fail", true, 1, 10),
        ],
      },
    );
    assert.equal(failed, 1);
    assert.equal(readFileSync(output, "utf8"), "failure-layer=project\nfailure-reason=merge-stops-failed\n");

    // Named stop reason and stale PR merge-base reason propagate distinctly.
    writeFileSync(output, "");
    const namedFail = await runMergeStops(
      { GITHUB_WORKSPACE: root, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output },
      {
        customChecks: [
          { ...delayed("No new code clones", true, 1, 5), reason: "merge-stop-clones" },
        ],
      },
    );
    assert.equal(namedFail, 1);
    assert.equal(readFileSync(output, "utf8"), "failure-layer=project\nfailure-reason=merge-stop-clones\n");

    writeFileSync(output, "");
    const staleBase = await runMergeStops(
      { GITHUB_WORKSPACE: root, RUNNER_TEMP: root, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output },
      {
        customChecks: [{
          name: "No new fixed critical dependency",
          reason: "merge-stop-dependencies",
          projectStop: true,
          async run() {
            return {
              status: 1,
              output: "::error::Dependency merge base is neither the PR base nor a later commit of it.\n",
            };
          },
        }],
      },
    );
    assert.equal(staleBase, 1);
    assert.equal(readFileSync(output, "utf8"), "failure-layer=project\nfailure-reason=stale-pr-merge-base\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A fixture repository with one commit, and the inline merge stops run on that commit.
async function withInlineMergeStops(prefix, prepare, inspect) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();

  try {
    git("init", "--quiet");
    prepare({ git, workspace });
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--no-verify", "-m", "fixture");
    const merge = git("rev-parse", "HEAD");
    const run = (check) => runMergeStops({
      ...process.env,
      GITHUB_WORKSPACE: workspace,
      RUNNER_TEMP: root,
      MERGE_STOPS_ISOLATED_WORKTREE: "true",
      MERGE_STOPS_MERGE: merge,
      GITHUB_OUTPUT: "",
      GITHUB_STEP_SUMMARY: "",
    }, { customChecks: [{ projectStop: true, ...check }] });
    await inspect({ git, workspace, run });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("inline merge stops read the exact merge in a separate worktree and remove it on failure", () => withInlineMergeStops(
  "inline-merge-stops-",
  ({ git, workspace }) => {
    writeFileSync(path.join(workspace, "marker"), "checked source");
    git("add", "marker");
  },
  async ({ git, workspace, run }) => {
    const marker = path.join(workspace, "marker");
    writeFileSync(marker, "workspace-only change");
    let inspected;
    const result = await run({
      name: "Inspect the checked source",
      run({ cwd, env }) {
        inspected = cwd;
        assert.notEqual(cwd, workspace);
        assert.equal(env.GITHUB_WORKSPACE, cwd);
        assert.equal(readFileSync(path.join(cwd, "marker"), "utf8"), "checked source");
        return { status: 1, output: "" };
      },
    });
    assert.equal(result, 1);
    assert.ok(inspected);
    assert.equal(existsSync(inspected), false);
    assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
    assert.equal(readFileSync(marker, "utf8"), "workspace-only change");
  },
));

const hasGitLfs = spawnSync("git", ["lfs", "version"], { encoding: "utf8" }).status === 0;

test("inline merge stops check out LFS pointers without downloading the objects", { skip: !hasGitLfs && "git-lfs is not installed" }, () => withInlineMergeStops(
  "inline-merge-stops-lfs-",
  ({ git, workspace }) => {
    // The LFS filter as git-lfs installs it, set here so no hook is installed.
    git("config", "filter.lfs.clean", "git-lfs clean -- %f");
    git("config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    git("config", "filter.lfs.process", "git-lfs filter-process");
    git("config", "filter.lfs.required", "true");
    writeFileSync(path.join(workspace, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    writeFileSync(path.join(workspace, "picture.bin"), "abc");
    git("add", ".");
  },
  async ({ workspace, run }) => {
    rmSync(path.join(workspace, ".git", "lfs", "objects"), { recursive: true, force: true });
    let pointer;
    const result = await run({
      name: "Read the LFS pointer",
      run({ cwd }) {
        pointer = readFileSync(path.join(cwd, "picture.bin"), "utf8");
        return { status: 0, output: "" };
      },
    });
    assert.equal(result, 0);
    assert.match(pointer, /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n/);
  },
));

async function startFixtureWorker(env, worker) {
  const state = startInlineStops(env, worker);
  for (let i = 0; i < 100 && !existsSync(path.join(state, "started")); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(existsSync(path.join(state, "started")));
  return state;
}

const linuxBackground = { skip: process.platform !== "linux" && "inline stops use Linux process groups" };

test("background stops overlap project work and join their separate outputs", linuxBackground, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "background-stops-"));
  try {
    const worker = path.join(root, "worker.mjs");
    writeFileSync(worker, `
      import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      import path from "node:path";
      const state = process.env.MERGE_STOPS_BACKGROUND;
      writeFileSync(path.join(state, "started"), "");
      while (!existsSync(path.join(state, "joined"))) await delay(10);
      writeFileSync(process.env.GITHUB_OUTPUT, "failure-layer=project\\nfailure-reason=merge-stop-secret\\n");
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, "stop summary\\n");
      writeFileSync(path.join(state, "result"), "1");
    `);
    const output = path.join(root, "output");
    const summary = path.join(root, "summary");
    const env = { ...process.env, RUNNER_TEMP: root, MERGE_STOPS_ISOLATED_WORKTREE: "true",
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary };
    const state = await startFixtureWorker(env, worker);
    assert.equal(existsSync(path.join(state, "result")), false);
    assert.equal(await joinInlineStops({ ...env, MERGE_STOPS_STATE: state }), 1);
    assert.equal(readFileSync(output, "utf8"), `state=${state}\nfailure-layer=project\nfailure-reason=merge-stop-secret\n`);
    assert.equal(readFileSync(summary, "utf8"), "stop summary\n");
    assert.equal(existsSync(state), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("joining cancelled background stops stops the process group and removes its worktree", linuxBackground, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "background-stops-cancel-"));
  try {
    const workspace = path.join(root, "repo");
    mkdirSync(workspace);
    const git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "--no-verify", "-qm", "fixture");
    const worker = path.join(root, "worker.mjs");
    writeFileSync(worker, `
      import { execFileSync } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import path from "node:path";
      const state = process.env.MERGE_STOPS_BACKGROUND;
      execFileSync("git", ["worktree", "add", "--detach", path.join(state, "source"), "HEAD"], { cwd: process.env.GITHUB_WORKSPACE });
      writeFileSync(path.join(state, "started"), "");
      setInterval(() => {}, 1000);
    `);
    const env = { ...process.env, RUNNER_TEMP: root, MERGE_STOPS_ISOLATED_WORKTREE: "true",
      GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" };
    const state = await startFixtureWorker(env, worker);
    const pid = Number(readFileSync(path.join(state, "pid"), "utf8"));
    assert.equal(await joinInlineStops({ ...env, MERGE_STOPS_STATE: state, MERGE_STOPS_CANCELLED: "true" }), 1);
    assert.equal(existsSync(state), false);
    assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed start terminates the worker group before removing its state", linuxBackground, async ({ mock }) => {
  const root = mkdtempSync(path.join(tmpdir(), "background-start-failure-"));
  try {
    const worker = path.join(root, "worker.mjs");
    writeFileSync(worker, "setInterval(() => {}, 1000);");
    const kill = process.kill;
    const calls = [];
    mock.method(process, "kill", (pid, signal) => {
      calls.push([pid, signal]);
      return kill(pid, signal);
    });
    assert.throws(() => startInlineStops({
      ...process.env, RUNNER_TEMP: root, MERGE_STOPS_ISOLATED_WORKTREE: "true",
      GITHUB_OUTPUT: root,
    }, worker), { code: "EISDIR" });
    assert.equal(calls.length, 1);
    const [group, signal] = calls[0];
    assert.ok(group < -1);
    assert.equal(signal, "SIGKILL");
    assert.deepEqual(readdirSync(root), ["worker.mjs"]);
    for (let i = 0; i < 100; i++) {
      try {
        kill(-group, 0);
      } catch (error) {
        assert.equal(error.code, "ESRCH");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail("The failed start left its worker running.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("joining an exited worker terminates descendants even without a result", linuxBackground, async ({ mock }) => {
  const root = mkdtempSync(path.join(tmpdir(), "background-stray-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    const pid = 12345;
    let calls = [];
    let groupAlive = true;
    // The worker is gone, but a descendant keeps its process group alive.
    mock.method(process, "kill", (target, signal) => {
      calls.push([target, signal]);
      if (target === -pid && signal === "SIGTERM") {
        groupAlive = false;
        return true;
      }
      if (target === -pid && groupAlive) throw new Error("Waited on the group instead of the worker.");
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    for (const hasResult of [false, true]) {
      calls = [];
      groupAlive = true;
      const state = mkdtempSync(path.join(root, "nddev-inline-stops-"));
      writeFileSync(path.join(state, "pid"), String(pid));
      if (hasResult) writeFileSync(path.join(state, "result"), "0");
      const joined = joinInlineStops({ RUNNER_TEMP: root, GITHUB_WORKSPACE: root, MERGE_STOPS_STATE: state });
      if (hasResult) assert.equal(await joined, 0);
      else await assert.rejects(joined, /exited without a result/);
      assert.deepEqual(calls, hasResult
        ? [[-pid, "SIGTERM"], [-pid, 0], [-pid, "SIGKILL"]]
        : [[pid, 0], [-pid, "SIGTERM"], [-pid, 0], [-pid, "SIGKILL"]]);
      assert.equal(groupAlive, false);
      assert.equal(existsSync(state), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function withBackgroundJoin(mock, run) {
  const root = mkdtempSync(path.join(tmpdir(), "background-join-"));
  try {
    const state = mkdtempSync(path.join(root, "nddev-inline-stops-"));
    const pid = 12345;
    writeFileSync(path.join(state, "pid"), String(pid));
    const env = {
      ...process.env,
      RUNNER_TEMP: root, GITHUB_WORKSPACE: root, MERGE_STOPS_STATE: state,
      GITHUB_OUTPUT: path.join(root, "output"), GITHUB_STEP_SUMMARY: path.join(root, "summary"),
    };
    const calls = [];
    let groupAlive = true;
    let workerProbes = 0;
    mock.method(process, "kill", (target, signal) => {
      calls.push([target, signal]);
      if (target === pid && signal === 0) {
        assert.ok(++workerProbes <= 3, "Unexpected repeated worker probe.");
        return true;
      }
      assert.equal(target, -pid);
      if (signal === "SIGTERM" && groupAlive) {
        groupAlive = false;
        return true;
      }
      if (groupAlive) return true;
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    const write = (name, content) => writeFileSync(path.join(state, name), content);
    const join = (options) => joinInlineStops(env, options);
    await run({ root, state, pid, env, calls, write, join });
    assert.equal(existsSync(state), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a published result completes the join even when the worker PID is still present", linuxBackground, async ({ mock }) => {
  await withBackgroundJoin(mock, async ({ pid, env, calls, write, join }) => {
    write("outputs", "status=complete\n");
    write("summary", "Complete summary\n");
    write("log", "Complete log\n");
    write("result", "0");
    const log = mock.method(process.stdout, "write", () => true);
    try {
      assert.equal(await join({
        readStat: () => `${pid} (worker) Z 1 2 3`,
        wait: () => assert.fail("The published result must not wait for PID reaping."),
      }), 0);
      assert.ok(log.mock.calls.some(({ arguments: args }) => String(args[0]) === "Complete log\n"));
    } finally {
      log.mock.restore();
    }
    assert.ok(!calls.some(([target]) => target === pid));
    assert.equal(readFileSync(env.GITHUB_OUTPUT, "utf8"), "status=complete\n");
    assert.equal(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), "Complete summary\n");
  });
});

function addIncompleteWorktree(root, state) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "--no-verify", "-qm", "fixture");
  git("worktree", "add", "--detach", path.join(state, "source"), "HEAD");
  return () => git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));
}

test("a zombie without a result fails with diagnostics and removes its worktree", linuxBackground, async ({ mock }) => {
  await withBackgroundJoin(mock, async ({ root, state, pid, calls, join }) => {
    const worktrees = addIncompleteWorktree(root, state);

    await assert.rejects(join({
      readStat: () => `${pid} (worker) with ) R) Z 1 2 3`,
      wait: () => assert.fail("A zombie is not a running worker."),
    }), /Background merge stops exited without a result\. result=false, last process state=Z, process group existed=true/);
    assert.ok(calls.some(([target, signal]) => target === -pid && signal === "SIGTERM"));
    assert.equal(worktrees().length, 1);
  });
});

test("sleeping and running workers without a result keep the join waiting", linuxBackground, async ({ mock }) => {
  await withBackgroundJoin(mock, async ({ pid, state, write, join }) => {
    const states = ["S", "R"];
    let waits = 0;
    assert.equal(await join({
      readStat: () => `${pid} (worker) ${states[waits]} 1 2 3`,
      wait: async () => {
        assert.ok(existsSync(path.join(state, "joined")));
        waits += 1;
        assert.ok(waits <= states.length);
        if (waits === states.length) write("result", "0");
      },
    }), 0);
    assert.equal(waits, states.length);
  });
});

test("a stat file disappearing between probes reports the last observed state", linuxBackground, async ({ mock }) => {
  await withBackgroundJoin(mock, async ({ root, pid, join }) => {
    execFileSync("git", ["init", "--quiet", root]);
    let waits = 0;
    await assert.rejects(join({
      readStat: () => {
        if (!waits) return `${pid} (worker) S 1 2 3`;
        throw Object.assign(new Error("No such file"), { code: "ENOENT" });
      },
      wait: async () => { assert.equal(++waits, 1); },
    }), /result=false, last process state=S, process group existed=true/);
  });
});

test("the join copies complete outputs only after the atomic result rename", linuxBackground, async ({ mock }) => {
  await withBackgroundJoin(mock, async ({ state, pid, env, write, join }) => {
    let waits = 0;
    write("result.tmp", "0");
    write("outputs", "partial");
    assert.equal(await join({
      readStat: () => `${pid} (worker) S 1 2 3`,
      wait: async () => {
        assert.equal(existsSync(env.GITHUB_OUTPUT), false);
        assert.equal(existsSync(env.GITHUB_STEP_SUMMARY), false);
        waits += 1;
        if (waits === 1) {
          write("outputs", "status=complete\n");
          write("summary", "Complete summary\n");
        } else if (waits === 2) {
          renameSync(path.join(state, "result.tmp"), path.join(state, "result"));
        } else {
          assert.fail("The join waited after the atomic result rename.");
        }
      },
    }), 0);
    assert.equal(waits, 2);
    assert.equal(readFileSync(env.GITHUB_OUTPUT, "utf8"), "status=complete\n");
    assert.equal(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), "Complete summary\n");
  });
});

test("cancellation during the wait terminates the group and removes its worktree", linuxBackground, async ({ mock }) => {
  await withBackgroundJoin(mock, async ({ root, state, pid, calls, join }) => {
    const worktrees = addIncompleteWorktree(root, state);
    let waits = 0;
    assert.equal(await join({
      readStat: () => `${pid} (worker) S 1 2 3`,
      wait: async () => {
        assert.equal(++waits, 1);
        process.emit("SIGTERM");
      },
    }), 1);
    assert.ok(calls.some(([target, signal]) => target === -pid && signal === "SIGTERM"));
    assert.equal(worktrees().length, 1);
  });
});
