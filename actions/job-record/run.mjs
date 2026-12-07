// Writes a job's summary and its structured record. The record uses OpenTelemetry's CI/CD and
// VCS attribute names; it holds no secret, token, path of a credential or command output.
import { dailySlot, elapsedSeconds, elapsedTime } from "../../lib/security-schedule.mjs";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { failureReasonPattern, runnerFailureReasons, upstreamFailureReasons } from "../../lib/project-command.mjs";
import { traceId, rootSpanId, jobSpanId, queueSpanId } from "../../lib/trace-identity.mjs";

const results = {
  success: "success",
  failure: "failure",
  cancelled: "cancellation",
  timeout: "timeout",
  timed_out: "timeout",
};
// GitHub Actions enforces a 5-day ceiling on self-hosted job execution; older or future timestamps
// indicate a stale or corrupt start file and are omitted instead of corrupting duration metrics.
export const MAX_DURATION_SECONDS = 5 * 24 * 60 * 60;
export const MAX_FUTURE_SKEW_SECONDS = 60;

export function sccache(text) {
  const stats = {};
  for (const [name, key] of [
    ["Compile requests", "requests"],
    ["Cache hits", "hits"],
    ["Cache misses", "misses"],
    ["Cache read errors", "read_errors"],
    ["Cache write errors", "write_errors"],
  ]) {
    const match = new RegExp(`^${name}\\s+(\\d+)\\s*$`, "m").exec(text ?? "");
    if (match) stats[key] = Number(match[1]);
  }
  return stats;
}

function readMeasuredFile(file) {
  try {
    if (file && lstatSync(file).isFile()) return readFileSync(file, "utf8").trim();
  } catch { /* Missing or unreadable measurement. */ }
  return "";
}

function nonnegative(value, name) {
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)))
    throw new Error(`${name} must be a measured nonnegative number`);
  return Number(value);
}

export function record(environment, now = new Date()) {
  const input = (name) => (environment[`INPUT_${name.toUpperCase()}`] ?? "").trim();
  const status = input("status");
  if (!Object.hasOwn(results, status)) throw new Error(`status must be one of: ${Object.keys(results).join(", ")}`);
  const type = input("task-type") || "test";
  if (!["build", "test", "deploy"].includes(type)) throw new Error("task-type must be build, test or deploy");
  const task = input("task");
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,79}$/.test(task)) throw new Error("task must be a short plain name");
  const server = (environment.GITHUB_SERVER_URL ?? "https://github.com").replace(/\/+$/, "");
  const repository = (environment.GITHUB_REPOSITORY ?? "").trim();
  const run = (environment.GITHUB_RUN_ID ?? "").trim();
  const attempt = environment.GITHUB_RUN_ATTEMPT ?? "";
  const job = input("check-run-id");
  if (job !== "" && !/^[1-9]\d{0,15}$/.test(job))
    throw new Error("check-run-id must be the job's numeric GitHub ID");
  const jobName = environment.GITHUB_JOB ?? "";
  const [owner = "", repositoryName = ""] = repository.split("/");
  const runUrl = repository && run ? `${server}/${repository}/actions/runs/${run}` : "";
  const document = {
    timestamp: now.toISOString(),
    severity: status === "success" ? "INFO" : "ERROR",
    "event.name": "nddev_ci.job.completed",
    "service.name": "nddev-ci",
    "cicd.pipeline.name": environment.GITHUB_WORKFLOW ?? "",
    "cicd.pipeline.run.id": run,
    "cicd.pipeline.run.url.full": runUrl,
    "cicd.pipeline.task.name": task,
    "cicd.pipeline.task.type": type,
    "cicd.pipeline.task.run.id": job || jobName,
    "cicd.pipeline.task.run.url.full": runUrl && job ? `${runUrl}/job/${job}` : "",
    "github.job.name": jobName,
    "cicd.worker.id": environment.RUNNER_NAME ?? "",
    "cicd.pipeline.task.run.result": results[status],
    "cicd.worker.name": environment.RUNNER_NAME ?? "",
    "vcs.owner.name": owner,
    "vcs.repository.name": repositoryName,
    "vcs.repository.url.full": repository ? `${server}/${repository}` : "",
    "vcs.ref.head.name": environment.GITHUB_HEAD_REF || environment.GITHUB_REF_NAME || "",
    "vcs.ref.head.revision": environment.GITHUB_SHA ?? "",
    "nddev_ci.event": environment.GITHUB_EVENT_NAME ?? "",
    "nddev_ci.run_attempt": Number(environment.GITHUB_RUN_ATTEMPT ?? 0),
    "nddev_ci.runner.environment": environment.RUNNER_ENVIRONMENT ?? "",
    "os.type": { Linux: "linux", macOS: "darwin", Windows: "windows" }[environment.RUNNER_OS] ?? "",
    "host.arch": { X64: "amd64", ARM64: "arm64" }[environment.RUNNER_ARCH] ?? os.arch(),
  };
  const trace = traceId(run, attempt);
  if (trace) {
    document.trace_id = trace;
    document.parent_span_id = rootSpanId(run, attempt);
  }
  if (job) {
    document.span_id = jobSpanId(job);
    document.queue_span_id = queueSpanId(job);
    document["github.job.id"] = job;
    document["nddev_ci.job.check_run_id"] = job;
  }
  const layer = input("failure-layer");
  if (layer !== "" && !["project", "library", "upstream"].includes(layer))
    throw new Error("failure-layer must be project, library or upstream");
  const explicitReason = input("failure-reason");
  if (explicitReason !== "" && !failureReasonPattern.test(explicitReason))
    throw new Error("failure-reason must be a short plain reason code");
  if (status === "failure") {
    const runnerReason = input("runner-reason");
    const upstreamReason = input("upstream-reason");
    if (layer !== "project" && runnerFailureReasons.has(runnerReason)) {
      document["nddev_ci.failure.layer"] = "runner";
      document["nddev_ci.failure.reason"] = runnerReason;
    } else if (layer !== "project" && upstreamFailureReasons.has(upstreamReason)) {
      document["nddev_ci.failure.layer"] = "upstream";
      document["nddev_ci.failure.reason"] = upstreamReason;
    } else {
      if (layer !== "") document["nddev_ci.failure.layer"] = layer;
      document["nddev_ci.failure.reason"] =
        explicitReason || (layer !== "" ? `${layer}-failure` : "job-failure");
    }
    const failureLayer = document["nddev_ci.failure.layer"];
    if (failureLayer && failureLayer !== "project") {
      document["cicd.pipeline.task.run.result"] = "error";
      document["error.type"] = document["nddev_ci.failure.reason"];
    }
  }
  const started = input("started-file");
  const queued = environment.NDDEV_CI_QUEUE_SECONDS;
  if (queued !== undefined) {
    if (queued !== "") document["nddev_ci.queue_seconds"] = nonnegative(queued, "NDDEV_CI_QUEUE_SECONDS");
  } else {
    const measured = readMeasuredFile(input("queue-file"));
    if (measured !== "") {
      try {
        document["nddev_ci.queue_seconds"] = nonnegative(measured, "queue-file");
      } catch {
        console.warn("::warning::Ignoring malformed queue-file measurement.");
      }
    }
  }
  for (const [name, key] of [
    ["buildkit-vertices", "vertices"], ["buildkit-cached", "cached"], ["buildkit-export-seconds", "export_seconds"],
  ]) {
    const value = input(name);
    if (value !== "") {
      const measured = nonnegative(value, name);
      if (key !== "export_seconds" && !Number.isSafeInteger(measured))
        throw new Error(`${name} must be an integer count`);
      document[`nddev_ci.buildkit.${key}`] = measured;
    }
  }
  if (document["nddev_ci.buildkit.cached"] !== undefined && document["nddev_ci.buildkit.vertices"] === undefined)
    throw new Error("buildkit-cached requires buildkit-vertices");
  if (document["nddev_ci.buildkit.cached"] > document["nddev_ci.buildkit.vertices"])
    throw new Error("buildkit-cached cannot exceed buildkit-vertices");
  if (started) {
    const raw = readMeasuredFile(started);
    if (/^\d+$/.test(raw)) {
      const seconds = Number(raw);
      const nowSeconds = Math.round(now.getTime() / 1000);
      const delta = nowSeconds - seconds;
      if (
        Number.isSafeInteger(seconds) &&
        seconds > 0 &&
        seconds <= nowSeconds + MAX_FUTURE_SKEW_SECONDS &&
        delta <= MAX_DURATION_SECONDS
      ) {
        document["nddev_ci.duration_seconds"] = Math.max(0, delta);
        if (document["nddev_ci.event"] === "schedule" && document["nddev_ci.run_attempt"] === 1) {
          const slot = dailySlot(input("schedule"), seconds * 1000);
          if (slot !== null) {
            document["nddev_ci.schedule.expected_at"] = new Date(slot).toISOString();
            document["nddev_ci.schedule.job_start_delay_seconds"] = elapsedSeconds(slot, seconds * 1000);
          }
        }
      }
    }
  }
  const clientSideCache = (environment.SCCACHE_CLIENT_SIDE ?? "").trim().toLowerCase();
  const sharedCompilerDaemon = clientSideCache !== "" && clientSideCache !== "0" && clientSideCache !== "false";
  const wrapper = environment.RUSTC_WRAPPER;
  document["nddev_ci.sccache.attribution"] = sharedCompilerDaemon ? "host_shared" : "none";
  if (!sharedCompilerDaemon && wrapper && path.basename(wrapper).startsWith("sccache") && existsSync(wrapper)) {
    const stats = spawnSync(wrapper, ["--show-stats"], { encoding: "utf8", timeout: 30000 });
    if (!stats.error && stats.status === 0) {
      const counters = Object.entries(sccache(stats.stdout));
      if (counters.length) document["nddev_ci.sccache.attribution"] = "per_slot";
      for (const [key, value] of counters) document[`nddev_ci.sccache.${key}`] = value;
    }
  }
  let receiptMeta = {};
  const receiptFile = started ? path.join(path.dirname(started), "nddev-ci-receipt.json") : "";
  if (receiptFile && existsSync(receiptFile)) {
    try {
      if (lstatSync(receiptFile).isFile()) {
        const parsed = JSON.parse(readFileSync(receiptFile, "utf8"));
        if (parsed && typeof parsed === "object") receiptMeta = parsed;
      }
    } catch {
      // Ignore unreadable receipt metadata; explicit inputs still apply.
    }
  }
  const receiptMode = input("receipt-mode") || String(receiptMeta.mode ?? "").trim();
  if (receiptMode !== "") {
    if (!["reused", "executed", "bypassed", "canary"].includes(receiptMode))
      throw new Error("receipt-mode must be reused, executed, bypassed or canary");
    document["nddev_ci.receipt.mode"] = receiptMode;
  }
  const reusedRun = input("reused-run-id") || String(receiptMeta.reused_run_id ?? "").trim();
  if (reusedRun !== "") {
    if (!/^[1-9]\d{0,15}$/.test(reusedRun))
      throw new Error("reused-run-id must be a numeric GitHub run ID");
    document["nddev_ci.receipt.reused_run_id"] = reusedRun;
  }
  const bypassReason = input("bypass-reason") || String(receiptMeta.bypass_reason ?? "").trim();
  if (bypassReason !== "") {
    if (!/^[a-z0-9-]{1,64}$/.test(bypassReason))
      throw new Error("bypass-reason must be a short plain reason code");
    document["nddev_ci.receipt.bypass_reason"] = bypassReason;
  }
  const canaryResult = input("canary-result") || String(receiptMeta.canary_result ?? "").trim();
  if (canaryResult !== "") {
    if (!["match", "mismatch"].includes(canaryResult))
      throw new Error("canary-result must be match or mismatch");
    document["nddev_ci.receipt.canary_result"] = canaryResult;
  }
  document.message = `${task} ${document["cicd.pipeline.task.run.result"]}`;
  return document;
}

export function main(environment = process.env, { now = new Date(), log = console.log } = {}) {
  const document = record(environment, now);
  const line = JSON.stringify(document);
  log(line);
  const seconds = document["nddev_ci.duration_seconds"];
  const queue = document["nddev_ci.queue_seconds"];
  const layer = document["nddev_ci.failure.layer"];
  const reason = document["nddev_ci.failure.reason"];
  const cache = Object.entries(document).filter(([key, value]) => key.startsWith("nddev_ci.sccache.") && typeof value === "number")
    .map(([key, value]) => `${key.slice("nddev_ci.sccache.".length)} ${value}`).join(", ");
  if (environment.GITHUB_STEP_SUMMARY)
    appendFileSync(environment.GITHUB_STEP_SUMMARY, [
      `### ${document["cicd.pipeline.task.name"]}: ${document["cicd.pipeline.task.run.result"]}`, "",
      "| Runner | System | Queue | Duration | Compiler cache |", "| --- | --- | --- | --- | --- |",
      `| ${document["cicd.worker.name"]} (${document["nddev_ci.runner.environment"]}) | ${document["os.type"]} ${document["host.arch"]} | ${queue === undefined ? "unknown" : `${queue}s`} | ${seconds === undefined ? "unknown" : `${Math.floor(seconds / 60)}m ${seconds % 60}s`} | ${cache || "none"} |`,
      "",
      ...(layer || reason ? [
        layer ? `Failure layer: \`${layer}\`${reason ? ` (\`${reason}\`)` : ""}` : `Failure reason: \`${reason}\``,
        "",
      ] : []),
      ...(document["nddev_ci.receipt.reused_run_id"] ? [
        `Step receipts: \`${document["nddev_ci.receipt.mode"] || "reused"}\` (reused run [#${document["nddev_ci.receipt.reused_run_id"]}](${document["vcs.repository.url.full"]}/actions/runs/${document["nddev_ci.receipt.reused_run_id"]})${document["nddev_ci.receipt.canary_result"] ? `, canary: \`${document["nddev_ci.receipt.canary_result"]}\`` : ""})`,
        "",
      ] : document["nddev_ci.receipt.bypass_reason"] ? [
        `Step receipts: \`bypassed\` (\`${document["nddev_ci.receipt.bypass_reason"]}\`)`,
        "",
      ] : []),
    ].join("\n"));
  const slot = document["nddev_ci.schedule.expected_at"];
  if (slot && environment.GITHUB_STEP_SUMMARY) {
    const delay = document["nddev_ci.schedule.job_start_delay_seconds"];
    const start = delay >= 60 ? `The job started late by ${elapsedTime(delay)}.` : "The job started in the scheduled minute.";
    const measured = queue === undefined ? "Runner wait was unavailable." : `Measured runner wait was ${elapsedTime(Math.floor(queue))}.`;
    appendFileSync(environment.GITHUB_STEP_SUMMARY, `\nDaily security slot: ${slot}. ${start} ${measured}\n\n`);
  } else if (environment["INPUT_SCHEDULE"] && environment.GITHUB_STEP_SUMMARY &&
      document["nddev_ci.event"] === "schedule" && document["nddev_ci.run_attempt"] === 1) {
    appendFileSync(environment.GITHUB_STEP_SUMMARY, "\nDaily security schedule timing is unavailable.\n\n");
  }
  // Our runners name a telemetry file the contour collects; GitHub's runners leave this unset.
  const sink = environment.NDDEV_CI_TELEMETRY_FILE ?? "";
  if (sink) {
    if (!path.isAbsolute(sink) || (existsSync(sink) && !lstatSync(sink).isFile()))
      throw new Error("NDDEV_CI_TELEMETRY_FILE must name a regular file by its absolute path");
    appendFileSync(sink, `${line}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  try { main(); }
  catch (error) {
    console.log(`::error::Job record: ${error.message}`);
    process.exitCode = 1;
  }
