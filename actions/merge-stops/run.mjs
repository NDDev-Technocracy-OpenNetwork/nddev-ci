import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkedMergeBase } from "../../lib/dependency-source.mjs";
import { checkWorkflowActions, loadRegistrySnapshot } from "../../lib/registry-resolve.mjs";

import { runOpenapi } from "./openapi.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const actionsDir = path.resolve(here, "..");

function spawnCapture(command, args, { cwd, env, timeoutMs = 300_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      chunks.push(Buffer.from(`${error.message}\n`, "utf8"));
      resolve({ status: 1, output: Buffer.concat(chunks).toString("utf8") });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ status: code ?? (signal ? 128 : 1), output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

async function runNodeAction(scriptRelPath, { cwd, env, extraEnv = {}, summaryFile = "" }) {
  const script = path.join(actionsDir, scriptRelPath);
  const childEnv = { ...env, ...extraEnv };
  if (summaryFile) childEnv.GITHUB_STEP_SUMMARY = summaryFile;
  return spawnCapture(process.execPath, [script], { cwd, env: childEnv });
}

async function runCommitMessages({ cwd, env, base, head, headRef, scratchDir }) {
  const lines = [];
  const customConfig = path.join(cwd, "committed.toml");
  let config = customConfig;
  const hasCustom = existsSync(customConfig);
  if (!hasCustom) {
    config = path.join(scratchDir, "committed.toml");
    writeFileSync(
      config,
      [
        'style = "conventional"',
        'allowed_types = ["feat", "fix", "chore", "docs", "style", "refactor", "perf", "test", "build", "ci", "revert"]',
        "subject_length = 72",
        "line_length = 100",
        "subject_capitalized = false",
        "imperative_subject = true",
        "no_fixup = true",
        "no_wip = true",
        'ignore_author_re = "^dependabot\\\\[bot\\\\] <49699333\\\\+dependabot\\\\[bot\\\\]@users\\\\.noreply\\\\.github\\\\.com>$"',
        "",
      ].join("\n"),
    );
  }
  const revArgs = headRef && !headRef.startsWith("refs/heads/gh-readonly-queue/")
    ? ["rev-list", "--no-merges", head, `^${base}`, "--not", `--exclude=origin/${headRef}`, "--remotes=origin"]
    : ["rev-list", "--no-merges", head, `^${base}`];
  const revList = await spawnCapture("git", revArgs, { cwd, env });
  if (revList.status !== 0) return { status: 0, output: revList.output };
  const commits = revList.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let failed = false;
  for (const commit of commits) {
    const header = spawnSync("git", ["log", "-1", "--format=%h %s", commit], { cwd, env, encoding: "utf8" });
    if (header.stdout) lines.push(header.stdout.trimEnd());
    const checked = await spawnCapture("committed", ["--config", config, `${commit}^..${commit}`], { cwd, env });
    if (checked.output) lines.push(checked.output.trimEnd());
    if (checked.status !== 0) failed = true;
    if (!hasCustom) {
      const author = spawnSync("git", ["log", "-1", "--format=%an <%ae>", commit], { cwd, env, encoding: "utf8" }).stdout.trim();
      if (author !== "dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>") {
        const body = spawnSync("git", ["log", "-1", "--format=%B", commit], { cwd, env, encoding: "utf8" }).stdout;
        const bodyLines = body.replace(/\n$/, "").split("\n");
        const short = commit.slice(0, 7);
        bodyLines.forEach((line, idx) => {
          if (idx === 0 && line.length > 72) {
            lines.push(`::warning::${short}: the subject has ${line.length} characters, more than 72`);
            failed = true;
          } else if (idx > 0 && line.length > 100) {
            lines.push(`::warning::${short}: line ${idx + 1} has ${line.length} characters, more than 100`);
            failed = true;
          }
        });
      }
    }
  }
  if (failed) {
    lines.push("::warning::the commit messages above differ from the commit rules; the merge is not stopped");
  }
  return { status: 0, output: lines.join("\n") + (lines.length ? "\n" : "") };
}

async function runClones({ cwd, env, base, head, merge, binDir, scratchDir }) {
  const gitEnv = { ...env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
  const mergeGroup = env.GITHUB_EVENT_NAME === "merge_group";
  let mergeBase;
  try {
    mergeBase = checkedMergeBase(cwd, { base, head, merge, mergeGroup });
  } catch (error) {
    return { status: 1, output: `::error::${String(error.message).replace(/[\r\n%]/g, " ")}\n` };
  }
  const cloneOut = mkdtempSync(path.join(scratchDir, "clones-"));
  const worktreeDir = path.join(cloneOut, "head");
  const policyFile = path.join(cloneOut, "policy.json");
  const blob = spawnSync("git", ["cat-file", "blob", `${mergeBase}:.jscpd.json`], { cwd, env: gitEnv, encoding: "utf8" });
  if (blob.status !== 0) {
    return { status: 1, output: "::error::Commit the project's .jscpd.json on the base branch before enabling the clone stop.\n" };
  }
  writeFileSync(policyFile, blob.stdout);
  const added = spawnSync("git", ["worktree", "add", "--detach", "--quiet", worktreeDir, "HEAD"], { cwd, env: gitEnv, encoding: "utf8" });
  if (added.status !== 0) {
    return { status: 1, output: `${added.stderr || ""}::error::Could not prepare a clean worktree for clone detection.\n` };
  }
  const jscpd = path.join(binDir, "jscpd");
  let res;
  try {
    res = await spawnCapture(
      jscpd,
      [".", "--config", policyFile, "--baseline-from-ref", mergeBase, "--no-gitignore", "--fail-on-new-clones=0", "--reporters", "json", "--silent", "--output", cloneOut],
      { cwd: worktreeDir, env: gitEnv },
    );
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd, env: gitEnv, encoding: "utf8" });
  }
  const reportPath = path.join(cloneOut, "jscpd-report.json");
  if (!existsSync(reportPath)) {
    return { status: 1, output: `${res.output}::error::The clone detector produced no report.\n` };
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
  return { status: res.status, output: outText ? `${outText}\n` : "" };
}

export function collectActionCheckFiles(cwd) {
  const files = [];
  const wfDir = path.join(cwd, ".github", "workflows");
  if (existsSync(wfDir)) {
    for (const name of readdirSync(wfDir).sort()) {
      if (!name.endsWith(".yml") && !name.endsWith(".yaml")) continue;
      files.push({
        path: `.github/workflows/${name}`,
        content: readFileSync(path.join(wfDir, name), "utf8"),
      });
    }
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (entry.name === "action.yml" || entry.name === "action.yaml")) {
        const rel = path.relative(cwd, full).split(path.sep).join("/");
        files.push({ path: rel, content: readFileSync(full, "utf8") });
      }
    }
  };
  for (const root of [path.join(cwd, ".github", "actions"), path.join(cwd, "actions")]) {
    if (existsSync(root)) walk(root);
  }
  return files;
}

function checkRegistryActions({ cwd, env, chunks }) {
  let stops = 0;
  const snapshot = loadRegistrySnapshot(env);
  if (snapshot) {
    const workflowFiles = collectActionCheckFiles(cwd);
    const actionCheck = checkWorkflowActions(snapshot, workflowFiles);
    if (actionCheck.violations.length > 0) {
      const baseRef = env.MERGE_STOPS_BASE || env.INPUT_BASE || "";
      const baseViolations = new Set();
      if (/^[0-9a-f]{40}$/.test(baseRef)) {
        const baseFiles = [];
        for (const wf of workflowFiles) {
          const blob = spawnSync("git", ["cat-file", "blob", `${baseRef}:${wf.path}`], { cwd, env, encoding: "utf8" });
          if (blob.status === 0) baseFiles.push({ path: wf.path, content: blob.stdout });
        }
        for (const item of checkWorkflowActions(snapshot, baseFiles).violations) {
          baseViolations.add(`${item.path}:${item.uses}`);
        }
      }
      for (const violation of actionCheck.violations) {
        const isExisting = baseViolations.has(`${violation.path}:${violation.uses}`);
        const level = isExisting ? "warning" : "error";
        chunks.push(`::${level}::Registry action check (${violation.path}:${violation.line}): ${violation.reason}`);
        if (!isExisting) stops += 1;
      }
    }
  }

  return stops;
}

export async function runWorkflows({ cwd, env, binDir }) {
  const hasWorkflows = existsSync(path.join(cwd, ".github", "workflows"));
  const hasActions = existsSync(path.join(cwd, ".github", "actions"));
  if (!hasWorkflows && !hasActions) {
    const chunks = ["No workflows in this repository."];
    const stops = existsSync(path.join(cwd, "actions")) ? checkRegistryActions({ cwd, env, chunks }) : 0;
    return { status: stops > 0 ? 1 : 0, output: chunks.join("\n") + "\n" };
  }
  const expectedShellcheck = path.join(binDir, "shellcheck");
  const resolved = spawnSync("bash", ["-c", "command -v shellcheck"], { cwd, env, encoding: "utf8" });
  if (resolved.status !== 0 || resolved.stdout.trim() !== expectedShellcheck) {
    return { status: 1, output: "::error::the pinned ShellCheck is not first on PATH\n" };
  }
  const scVer = spawnSync(expectedShellcheck, ["--version"], { cwd, env, encoding: "utf8" });
  const versionLine = (scVer.stdout || "").split("\n")[1] || "";

  const [actionlintRes, zizmorRes, poutineRes] = await Promise.all([
    hasWorkflows ? spawnCapture(path.join(binDir, "actionlint"), [], { cwd, env }) : Promise.resolve({ status: 0, output: "" }),
    spawnCapture(path.join(binDir, "zizmor"), ["--no-progress", "--min-severity", "high", ".github"], { cwd, env }),
    new Promise((resolve) => {
      const child = spawn(path.join(binDir, "poutine"), ["analyze_local", ".", "--quiet", "--disable-version-check", "--format", "json"], {
        cwd, env, stdio: ["ignore", "pipe", "pipe"],
      });
      const out = [];
      const err = [];
      child.stdout.on("data", (chunk) => out.push(chunk));
      child.stderr.on("data", (chunk) => err.push(chunk));
      child.on("error", (error) => resolve({ status: 1, stdout: "", stderr: `${error.message}\n` }));
      child.on("close", (code, signal) => resolve({
        status: code ?? (signal ? 128 : 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }));
    }),
  ]);

  const chunks = [];
  if (versionLine) chunks.push(versionLine);
  if (actionlintRes.output.trimEnd()) chunks.push(actionlintRes.output.trimEnd());
  if (zizmorRes.output.trimEnd()) chunks.push(zizmorRes.output.trimEnd());
  if (poutineRes.stderr.trimEnd()) chunks.push(poutineRes.stderr.trimEnd());

  if (actionlintRes.status !== 0 || zizmorRes.status !== 0 || poutineRes.status !== 0) {
    return {
      status: 1,
      reason: zizmorRes.status !== 0 ? "merge-stop-zizmor" : "merge-stop-workflow",
      output: chunks.join("\n") + "\n",
    };
  }

  let report;
  try {
    report = JSON.parse(poutineRes.stdout);
  } catch {
    chunks.push("::error::poutine did not produce valid JSON output.");
    return { status: 1, output: chunks.join("\n") + "\n" };
  }
  const levels = {};
  for (const [name, rule] of Object.entries(report.rules || {})) {
    levels[name] = rule?.level || "";
  }
  let stops = 0;
  for (const finding of report.findings || []) {
    const level = levels[finding.rule_id] || "";
    const meta = finding.meta || {};
    chunks.push(`${level || "note"}: ${finding.rule_id} in ${meta.path}:${meta.line} ${meta.details || ""}`);
    if (level === "warning" || level === "error") stops += 1;
  }

  stops += checkRegistryActions({ cwd, env, chunks });

  return { status: stops > 0 ? 1 : 0, output: chunks.join("\n") + (chunks.length ? "\n" : "") };
}

function flushResult(name, result, summaryFile, targetSummary) {
  process.stdout.write(`::group::${name}\n`);
  if (result.output) {
    process.stdout.write(result.output);
    if (!result.output.endsWith("\n")) process.stdout.write("\n");
  }
  process.stdout.write("::endgroup::\n");
  if (summaryFile && targetSummary && existsSync(summaryFile)) {
    const extra = readFileSync(summaryFile, "utf8");
    if (extra) appendFileSync(targetSummary, extra);
  }
}

export async function runMergeStops(environment = process.env, { customChecks = null } = {}) {
  const workspace = environment.GITHUB_WORKSPACE || process.cwd();
  const tempRoot = environment.RUNNER_TEMP || tmpdir();
  const binDir = environment.MERGE_STOPS_BIN || path.join(tempRoot, "nddev-ci", "bin");
  const base = environment.MERGE_STOPS_BASE || environment.INPUT_BASE || "";
  const head = environment.MERGE_STOPS_HEAD || environment.INPUT_HEAD || "";
  const merge = environment.MERGE_STOPS_MERGE || environment.INPUT_MERGE || "";
  const headRef = environment.MERGE_STOPS_HEAD_REF || environment["INPUT_HEAD-REF"] || environment.GITHUB_HEAD_REF || "";
  const schema = environment.MERGE_STOPS_OPENAPI_SCHEMA || "";
  const newClones = (environment.MERGE_STOPS_NEW_CLONES || environment["INPUT_NEW-CLONES"]) === "true";
  const upstreamBranch = environment.MERGE_STOPS_UPSTREAM_BRANCH || environment["INPUT_UPSTREAM-BRANCH"] || "";
  const token = environment.MERGE_STOPS_GITHUB_TOKEN || environment["INPUT_GITHUB-TOKEN"] || environment.GH_TOKEN || "";
  const targetSummary = environment.GITHUB_STEP_SUMMARY || "";
  const outputFile = environment.GITHUB_OUTPUT || "";

  const scratchDir = mkdtempSync(path.join(environment.MERGE_STOPS_BACKGROUND || tempRoot, "nddev-merge-stops-"));
  const isolate = environment.MERGE_STOPS_ISOLATED_WORKTREE === "true";
  const cwd = isolate ? path.join(scratchDir, "source") : workspace;
  let added = false;

  try {
    if (isolate) {
      if (!/^[a-f0-9]{40}$/.test(merge)) throw new Error("An exact merge commit is required for inline merge stops.");
      // The stops read text and LFS pointers, never LFS content, and this checkout has no LFS
      // credentials, so it keeps the pointers instead of downloading the objects.
      const checkout = await spawnCapture("git", ["worktree", "add", "--detach", "--quiet", cwd, merge], {
        cwd: workspace,
        env: { ...environment, GIT_LFS_SKIP_SMUDGE: "1" },
      });
      if (checkout.status !== 0) throw new Error(`Could not prepare the inline merge stops worktree. ${checkout.output.trim()}`);
      added = true;
    }
    const envWithBin = {
      ...environment,
      GITHUB_WORKSPACE: cwd,
      PATH: `${binDir}${path.delimiter}${environment.PATH || ""}`,
    };
    const depSummary = path.join(scratchDir, "dep-summary.md");
    const checks = customChecks ?? [
      {
        name: "Change authorship",
        reason: "merge-stop-authorship",
        projectStop: true,
        run: () => runNodeAction("authorship/run.mjs", {
          cwd, env: envWithBin,
          extraEnv: { INPUT_BASE: base, INPUT_HEAD: head, "INPUT_UPSTREAM-BRANCH": upstreamBranch },
        }),
      },
      {
        name: "Build conventions",
        projectStop: false,
        run: () => runNodeAction("build-conventions/run.mjs", { cwd, env: envWithBin }),
      },
      {
        name: "Commit messages",
        projectStop: false,
        run: () => runCommitMessages({ cwd, env: envWithBin, base, head, headRef, scratchDir }),
      },
      ...(environment.GITHUB_EVENT_NAME !== "merge_group" ? [{
        name: "Pull request text",
        projectStop: false,
        run: () => spawnCapture("python3", ["-I", path.join(here, "pr-text.py")], { cwd, env: envWithBin }),
      }] : []),
      {
        name: "No secret in the change",
        reason: "merge-stop-secret",
        projectStop: true,
        run: () => runNodeAction("secret-scan/run.mjs", {
          cwd, env: envWithBin, extraEnv: { INPUT_BASE: base, INPUT_HEAD: head },
        }),
      },
      {
        name: "No new fixed critical dependency",
        reason: "merge-stop-dependencies",
        projectStop: true,
        summaryFile: depSummary,
        run: () => runNodeAction("dependency-guard/run.mjs", {
          cwd, env: envWithBin, summaryFile: depSummary,
          extraEnv: { INPUT_BASE: base, INPUT_HEAD: head, INPUT_MERGE: merge, "INPUT_GITHUB-TOKEN": token },
        }),
      },
      ...(schema ? [{
        name: "OpenAPI compatibility",
        reason: "merge-stop-openapi",
        projectStop: true,
        run: async () => {
          const result = await runOpenapi({
            cwd, env: envWithBin, base, head, merge, schema, binDir, scratchDir, compare: spawnCapture,
          });
          const output = result.output.trimEnd().split("\n").map((line) => `oasdiff: ${line}`).join("\n");
          return { ...result, output };
        },
      }] : []),
      ...(newClones ? [{
        name: "No new code clones",
        reason: "merge-stop-clones",
        projectStop: true,
        run: () => runClones({ cwd, env: envWithBin, base, head, merge, binDir, scratchDir }),
      }] : []),
      {
        name: "No dangerous workflow",
        reason: "merge-stop-workflow",
        projectStop: true,
        run: () => runWorkflows({ cwd, env: envWithBin, binDir }),
      },
    ];

    const settled = await Promise.allSettled(
      checks.map(async (check) => {
        const result = await check.run({ cwd, env: envWithBin });
        flushResult(check.name, result, check.summaryFile, targetSummary);
        return { ...check, result };
      }),
    );
    const results = settled.map((entry) => {
      if (entry.status === "rejected") throw entry.reason;
      return entry.value;
    });

    // Keep the planner measurement after the project command as well as the parallel stops.
    if (environment.MERGE_STOPS_BACKGROUND) {
      while (!existsSync(path.join(environment.MERGE_STOPS_BACKGROUND, "joined"))) await delay(100);
    }
    // Run planner-speed uncontended after parallel checks settle so CPU timings stay clean.
    const plannerCheck = customChecks ? null : await runNodeAction("planner-speed/run.mjs", {
      cwd, env: envWithBin, extraEnv: { INPUT_BASE: base, INPUT_MERGE: merge },
    });
    if (plannerCheck) {
      flushResult("Planner speed", plannerCheck, "", targetSummary);
      results.push({ name: "Planner speed", reason: "merge-stop-planner-speed", projectStop: true, result: plannerCheck });
    }

    const failedProjectStops = results.filter((entry) => entry.projectStop && entry.result.status !== 0);
    if (failedProjectStops.length > 0) {
      const first = failedProjectStops[0];
      const staleMergeBase = first.result.output?.includes(
        "Dependency merge base is neither the PR base nor a later commit of it.",
      );
      const failureReason = staleMergeBase
        ? "stale-pr-merge-base"
        : (first.result.reason || first.reason || "merge-stops-failed");
      if (outputFile) appendFileSync(outputFile, `failure-layer=project\nfailure-reason=${failureReason}\n`);
      for (const entry of failedProjectStops) {
        process.stderr.write(`::error::Merge stop failed: ${entry.name}\n`);
      }
      return 1;
    }
    return 0;
  } finally {
    try {
      if (added) {
        const removed = await spawnCapture("git", ["worktree", "remove", "--force", cwd], { cwd: workspace, env: environment });
        if (removed.status !== 0) throw new Error(`Could not remove the inline merge stops worktree. ${removed.output.trim()}`);
      }
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }
}

const statePrefix = "nddev-inline-stops-";

function signalProcess(pid, signal) {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

function readProcessStat(pid) {
  return readFileSync(`/proc/${pid}/stat`, "utf8");
}

function processExists(pid, readStat, observeState) {
  if (!signalProcess(pid, 0)) return false;
  if (process.platform !== "linux") return true;
  let stat;
  try {
    stat = readStat(pid);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return false;
    throw error;
  }
  // The command name may itself contain spaces and closing parentheses.
  const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
  if (/^[RSDZTtWXxKPI]$/.test(state)) observeState(state);
  return state !== "Z";
}

function signalGroup(pid, signal) {
  return signalProcess(-pid, signal);
}

export function startInlineStops(environment = process.env, worker = fileURLToPath(import.meta.url)) {
  if (process.platform !== "linux" || environment.MERGE_STOPS_ISOLATED_WORKTREE !== "true") {
    throw new Error("Background merge stops require a Linux runner and an isolated worktree.");
  }
  const state = mkdtempSync(path.join(environment.RUNNER_TEMP, statePrefix));
  const log = openSync(path.join(state, "log"), "w");
  let pid;
  try {
    const child = spawn(process.execPath, [worker], {
      detached: true,
      stdio: ["ignore", log, log],
      env: {
        ...environment,
        MERGE_STOPS_MODE: "worker", MERGE_STOPS_BACKGROUND: state,
        GITHUB_OUTPUT: path.join(state, "outputs"),
        GITHUB_STEP_SUMMARY: path.join(state, "summary"),
        GITHUB_ENV: path.join(state, "env"),
        GITHUB_PATH: path.join(state, "path"),
      },
    });
    pid = child.pid;
    if (!pid) throw new Error("Could not start background merge stops.");
    writeFileSync(path.join(state, "pid"), String(pid));
    child.unref();
    if (environment.GITHUB_OUTPUT) appendFileSync(environment.GITHUB_OUTPUT, `state=${state}\n`);
    return state;
  } catch (error) {
    try {
      if (pid) signalGroup(pid, "SIGKILL");
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
    throw error;
  } finally {
    closeSync(log);
  }
}

function removeInlineWorktrees(state, environment) {
  const cwd = environment.GITHUB_WORKSPACE || process.cwd();
  const list = spawnSync("git", ["worktree", "list", "--porcelain", "-z"], { cwd, env: environment, encoding: "utf8" });
  if (list.status !== 0) throw new Error("Could not list cancelled merge-stop worktrees.");
  const worktrees = list.stdout.split("\0")
    .filter((line) => line.startsWith("worktree " + state + path.sep))
    .map((line) => line.slice("worktree ".length))
    .sort((a, b) => b.length - a.length);
  for (const worktree of worktrees) {
    const removed = spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd, env: environment, encoding: "utf8" });
    if (removed.status !== 0) throw new Error("Could not remove a cancelled merge-stop worktree.");
  }
}

export async function joinInlineStops(environment = process.env, { readStat = readProcessStat, wait = delay } = {}) {
  const state = environment.MERGE_STOPS_STATE || "";
  if (path.dirname(state) !== environment.RUNNER_TEMP || !path.basename(state).startsWith(statePrefix)) {
    throw new Error("Invalid background merge-stop state.");
  }
  const pid = Number(readFileSync(path.join(state, "pid"), "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid background merge-stop process.");
  const result = path.join(state, "result");
  let lastState = "unknown";
  let groupExisted = false;
  const observeState = (state) => { lastState = state; };
  let cancelled = environment.MERGE_STOPS_CANCELLED === "true";
  const cancel = () => { cancelled = true; };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    try {
      if (!cancelled) writeFileSync(path.join(state, "joined"), "");
      while (!cancelled && !existsSync(result) && processExists(pid, readStat, observeState)) await wait(100);
    } finally {
      // A descendant may outlive the worker. Do not let it keep the join waiting.
      groupExisted = signalGroup(pid, "SIGTERM");
      if (groupExisted) {
        for (let i = 0; i < 10 && signalGroup(pid, 0); i++) await wait(100);
        signalGroup(pid, "SIGKILL");
      }
      if (!existsSync(result)) removeInlineWorktrees(state, environment);
    }
    const log = path.join(state, "log");
    if (existsSync(log)) process.stdout.write(readFileSync(log));
    for (const [name, destination] of [["outputs", environment.GITHUB_OUTPUT], ["summary", environment.GITHUB_STEP_SUMMARY]]) {
      const source = path.join(state, name);
      if (destination && existsSync(source)) appendFileSync(destination, readFileSync(source));
    }
    if (cancelled) return 1;
    if (!existsSync(result)) {
      throw new Error(`Background merge stops exited without a result. result=false, last process state=${lastState}, process group existed=${groupExisted}.`);
    }
    return Number(readFileSync(result, "utf8")) === 0 ? 0 : 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    rmSync(state, { recursive: true, force: true });
  }
}

async function main(environment = process.env) {
  const mode = environment.MERGE_STOPS_MODE || "run";
  if (mode === "start") {
    startInlineStops(environment);
    return 0;
  }
  if (mode === "join") return joinInlineStops(environment);
  let code = 1;
  try {
    code = await runMergeStops(environment);
  } catch (error) {
    console.error(`::error::${String(error.message).replace(/[\r\n%]/g, " ")}`);
    if (environment.GITHUB_OUTPUT) appendFileSync(environment.GITHUB_OUTPUT, "failure-layer=library\nfailure-reason=merge-stops-execution-failed\n");
  }
  if (mode === "worker") {
    const state = environment.MERGE_STOPS_BACKGROUND;
    writeFileSync(path.join(state, "result.tmp"), String(code));
    renameSync(path.join(state, "result.tmp"), path.join(state, "result"));
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`::error::${String(error.message).replace(/[\r\n%]/g, " ")}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "failure-layer=library\nfailure-reason=merge-stops-execution-failed\n");
    process.exitCode = 1;
  });
}
