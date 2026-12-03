import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, createReadStream, mkdtempSync, openSync, readdirSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inspectOciArtifact, isTransientHttpResponse, pullOciArtifacts, repositoryIsPrivate, retryableFetch, upstreamReasonForCause } from "./oci-artifacts.mjs";
import { ReleaseError, artifactNames, limits, selectQualifiedRun } from "./release.mjs";

const refuse = (message, options) => { throw new ReleaseError(message, options); };
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const timestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));

function transportUrl(value) {
  let url;
  try { url = new URL(value); } catch { refuse("Invalid declared transport URL."); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
      url.username || url.password || url.hash || /[\r\n\0]/.test(value))
    refuse("Transport URLs require HTTPS without credentials or fragments.");
  return url;
}

export function writeUpstreamReason(error, output = process.env.GITHUB_OUTPUT) {
  if (error instanceof ReleaseError && error.upstreamReason && output)
    appendFileSync(output, `upstream-reason=${error.upstreamReason}\n`);
}

export function client(token, api = "https://api.github.com", {retryReads = false, apiVersion = "2022-11-28"} = {}) {
  const base = transportUrl(api);
  if (base.search) refuse("The API base cannot contain a query.");
  async function readResponse(method, route, {body, accept, raw, upload = false, timeout = 60000} = {}, consume) {
    const url = transportUrl(/^https?:/.test(route) ? route : `${base.href.replace(/\/$/, "")}${route}`);
    const uploadOrigin = base.hostname === "api.github.com" ? "https://uploads.github.com" : base.origin;
    if (url.origin !== base.origin && !(upload && method === "POST" && url.origin === uploadOrigin))
      refuse("API credentials cannot leave their declared origin.");
    const retry = retryReads && method === "GET" && body === undefined && !raw;
    return retryableFetch((signal) => fetch(url, {
      method, redirect: "manual", signal,
      headers: {Accept: accept ?? "application/vnd.github+json", ...(token ? {Authorization: `Bearer ${token}`} : {}),
        "User-Agent": "nddev-ci", "X-GitHub-Api-Version": apiVersion,
        ...(method === "GET" ? {"Cache-Control": "no-cache"} : {}),
        ...(body === undefined || raw ? {} : {"Content-Type": "application/json"}), ...(raw?.headers ?? {})},
      body: raw ? raw.body : body === undefined ? undefined : JSON.stringify(body),
      ...(raw ? {duplex: "half"} : {}),
    }), {
      retry, timeout, consume,
      shouldRetryResponse: isTransientHttpResponse,
      onUnretriedError: (cause) => refuse(
        cause ? `The declared API transport did not complete (${cause}).` : "The declared API transport did not complete.",
        { upstreamReason: upstreamReasonForCause("github", cause) },
      ),
      onExhausted: (attempt, cause) => refuse(
        `The API read failed after ${attempt} attempt${attempt === 1 ? "" : "s"} (${cause}).`,
        { upstreamReason: upstreamReasonForCause("github", cause) },
      ),
    });
  }
  const request = (method, route, options) => readResponse(method, route, options);
  async function json(method, route, options = {}) {
    return readResponse(method, route, options, async (response) => {
      if (response.status === 404 && options.optional) { await response.body?.cancel(); return null; }
      if (!response.ok) {
        await response.body?.cancel();
        refuse(
          `The API request failed with HTTP ${response.status}.`,
          response.status >= 500 && response.status < 600 ? { upstreamReason: "github-5xx" } : undefined,
        );
      }
      if (response.status === 204) return null;
      try { return await response.json(); } catch (error) {
        if (retryReads && method === "GET" && !(error instanceof SyntaxError)) throw error;
        refuse("The API returned malformed JSON.");
      }
    });
  }
  const read = (route, options, consume) => readResponse("GET", route, options, consume);
  return {request, json, read, retryReads};
}

function identity(value) {
  const {repository, sha, workflowPath, branch, event = "push"} = value;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "") ||
      !/^[a-f0-9]{40}$/.test(sha ?? "") ||
      !/^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(workflowPath ?? "") ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch ?? "") || branch.includes("..") ||
      !["push", "workflow_dispatch"].includes(event))
    refuse("Qualification requires an exact repository, commit, full-check workflow, branch and event.");
  return {repository, sha, workflowPath, branch, event};
}

const sameRunSource = (run, where) => run?.head_sha === where.sha && run.head_branch === where.branch &&
  run.event === where.event && run.path === where.workflowPath && run.repository?.full_name === where.repository &&
  run.head_repository?.full_name === where.repository;
const sameAttempt = (run, expected) => ["id", "run_number", "run_attempt", "run_started_at"]
  .every((key) => run?.[key] === expected[key]);
const sameOutcome = (run, expected) => sameAttempt(run, expected) &&
  run.status === expected.status && run.conclusion === expected.conclusion;

function workflowRunsRoute(where) {
  const workflow = where.workflowPath.split("/").at(-1);
  return `/repos/${where.repository}/actions/workflows/${workflow}/runs`;
}

async function exactRuns(github, where, timeout) {
  const listed = await github.json("GET", `${workflowRunsRoute(where)}?head_sha=${where.sha}&branch=${encodeURIComponent(where.branch)}&event=${where.event}&per_page=100`,
    {timeout});
  if (!Number.isSafeInteger(listed?.total_count) || listed.total_count < 0 || listed.total_count > limits.runs ||
      !Array.isArray(listed.workflow_runs) || listed.workflow_runs.length !== listed.total_count)
    refuse("The qualifying run inventory is malformed or truncated.");
  if (listed.workflow_runs.some((run) => !sameRunSource(run, where)))
    refuse("No qualification: the filtered run inventory contains foreign identity.");
  return listed.workflow_runs;
}

// Use a complete workflow listing when the exact push filter returns no rows. A recent page
// alone cannot prove that a newer run for this source was not omitted by the filter.
async function unfilteredRuns(github, where, timeout) {
  const pageSize = 100;
  const maxPages = 50;
  const deadline = Date.now() + timeout;
  async function readPage(page) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) refuse("The unfiltered run inventory exceeded its read deadline.");
    return github.json("GET", `${workflowRunsRoute(where)}?per_page=${pageSize}&page=${page}`, {timeout: remaining});
  }
  const first = await readPage(1);
  const total = first?.total_count;
  if (!Number.isSafeInteger(total) || total < 0 || total > maxPages * pageSize)
    refuse("The unfiltered run inventory exceeds its bound or has no valid count.");
  const runs = [];
  const ids = new Set();
  const numbers = new Set();
  function validate(listed, page) {
    const length = Math.min(pageSize, total - (page - 1) * pageSize);
    if (listed?.total_count !== total || !Array.isArray(listed.workflow_runs) || listed.workflow_runs.length !== length ||
        listed.workflow_runs.some((run) => !positive(run?.id) || !positive(run.run_number) ||
          run.path !== where.workflowPath || run.repository?.full_name !== where.repository ||
          typeof run.head_repository?.full_name !== "string" || !/^[a-f0-9]{40}$/.test(run.head_sha ?? "") ||
          typeof run.head_branch !== "string" || typeof run.event !== "string"))
      refuse("The unfiltered run inventory is incomplete or has malformed identity.");
    return listed.workflow_runs;
  }
  function append(listed, page) {
    for (const run of validate(listed, page)) {
      if (ids.has(run.id) || numbers.has(run.run_number))
        refuse("The unfiltered run inventory has repeated run identity.");
      ids.add(run.id);
      numbers.add(run.run_number);
      runs.push(run);
    }
  }
  const pageCount = Math.ceil(total / pageSize);
  const batchSize = 4;
  async function visitPages(firstPage, visit) {
    visit(firstPage, 1);
    for (let page = 2; page <= pageCount; page += batchSize) {
      const batch = await Promise.all(Array.from({length: Math.min(batchSize, pageCount - page + 1)},
        (_, index) => readPage(page + index)));
      batch.forEach((listed, index) => visit(listed, page + index));
    }
  }
  await visitPages(first, append);
  const runIdentity = (run) => [run.id, run.run_number, run.path, run.head_sha, run.head_branch, run.event,
    run.repository.full_name, run.head_repository.full_name];
  function sameObservation(run, previous) {
    const identity = runIdentity(previous);
    if (runIdentity(run).some((value, index) => value !== identity[index])) return false;
    if (run.head_sha !== where.sha || run.head_branch !== where.branch) return true;
    return sameOutcome(run, previous) && (run.event !== "workflow_dispatch" ||
      (run.display_title === previous.display_title && run.actor?.id === previous.actor?.id &&
        run.triggering_actor?.id === previous.triggering_actor?.id));
  }
  async function confirm() {
    await visitPages(await readPage(1), (listed, page) => {
      const offset = (page - 1) * pageSize;
      if (validate(listed, page).some((run, index) => !sameObservation(run, runs[offset + index])))
        refuse("The unfiltered run inventory changed during qualification.");
    });
  }
  return {runs, confirm};
}

export function fallbackActor(value) {
  if (value === "") return null;
  const actor = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !positive(actor))
    refuse("The branch fallback App actor ID must be a positive integer.");
  return actor;
}

export function isHostedFallbackRun(run, actor) {
  return run.event === "workflow_dispatch" && run.display_title === "Contour hosted fallback" &&
    run.actor?.id === actor && run.triggering_actor?.id === actor;
}

// The state of an exact commit's full check now: qualified, pending, failed or missing.
export async function checkState(github, expected, {
  timeout = 60000, fallbackActorId = "", recoverMissingPush = false, requireRecoveryEvidence = false,
  recoveryRequiresFullJob = true,
} = {}) {
  const where = identity(expected);
  if (requireRecoveryEvidence && where.event !== "push")
    refuse("Recovered qualification requires the branch push selection.");
  const actorId = fallbackActorId && where.event === "push" ? fallbackActor(fallbackActorId) : null;
  const dispatch = {...where, event: "workflow_dispatch"};
  const isTrustedDispatch = (run) => actorId !== null && sameRunSource(run, dispatch) && isHostedFallbackRun(run, actorId);
  const [pushes, dispatches] = await Promise.all([
    exactRuns(github, where, timeout), actorId === null ? [] : exactRuns(github, dispatch, timeout),
  ]);
  const trusted = dispatches.filter(isTrustedDispatch);
  const exactCandidates = [...pushes, ...trusted];
  const recovered = where.event === "push" && (requireRecoveryEvidence || (recoverMissingPush && !pushes.length))
    ? await unfilteredRuns(github, where, timeout) : null;
  const candidates = recovered
    ? recovered.runs.filter((run) => sameRunSource(run, where) || isTrustedDispatch(run)) : exactCandidates;
  const selected = selectQualifiedRun(candidates, where, () => true);
  if (recovered) {
    // A visible dispatch can agree with its recovered record while a newer push decides the result.
    for (const visible of [pushes, trusted]) {
      if (!visible.length) continue;
      const {event} = visible[0];
      const isEvent = (run) => run.event === event;
      const filtered = selectQualifiedRun(visible, where, isEvent).run;
      const observed = selectQualifiedRun(candidates, where, isEvent).run;
      if (!observed || !sameOutcome(filtered, observed))
        refuse("The exact and recovered run inventories disagree on the latest applicable attempt.");
    }
  }
  if (selected.state !== "qualified" || (!recovered && (actorId === null || selected.run.event === "push"))) return selected;
  const {id, run_attempt: attempt} = selected.run;
  if (recoveryRequiresFullJob || selected.run.event !== "push") {
    const listed = await github.json("GET",
      `/repos/${where.repository}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`, {timeout});
    if (!Number.isSafeInteger(listed?.total_count) || listed.total_count < 0 ||
        listed.total_count > 100 || !Array.isArray(listed.jobs) || listed.jobs.length !== listed.total_count)
      refuse(recovered ? "The recovered full job inventory is malformed or truncated." :
        "The fallback job inventory is malformed or truncated.");
    const full = listed.jobs.filter((job) => job?.name === "check / full check");
    if (full.length !== 1 || !positive(full[0].id) || full[0].run_id !== id ||
        full[0].run_attempt !== attempt || full[0].head_sha !== where.sha ||
        full[0].status !== "completed" || full[0].conclusion !== "success")
      return {state: "failed", run: selected.run, reason: recovered ? "The recovered full check job did not pass." :
        "The exact hosted fallback full job did not pass."};
  }
  if (recovered) {
    await recovered.confirm();
    const latest = await github.json("GET", `/repos/${where.repository}/actions/runs/${id}`, {timeout});
    if (!(sameRunSource(latest, where) || isTrustedDispatch(latest)) ||
        latest.event !== selected.run.event || !sameOutcome(latest, selected.run))
      refuse("The recovered run attempt changed during qualification.");
    return {...selected, recovered: true};
  }
  return selected;
}

export function qualificationWorkflows(primary, additional = "") {
  if (!/^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(primary ?? "") || typeof additional !== "string")
    refuse("Qualification requires workflow file names.");
  const extra = additional.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
  if (extra.length > 8 || extra.some((name) => !/^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(name)))
    refuse("Required workflows must be at most eight workflow file names.");
  const paths = [primary, ...extra.map((name) => `.github/workflows/${name}`)];
  if (new Set(paths).size !== paths.length) refuse("A qualification workflow is repeated.");
  return paths;
}

export async function checkWorkflowStates(github, expected, workflows, {
  fallbackActorId, recoveryRequiresFullJob = true, requiredRecoveryWorkflows = [], ...options
} = {}) {
  const states = await Promise.all(workflows.map((workflowPath, index) => checkState(github, {...expected, workflowPath},
    {...options, fallbackActorId: index === 0 ? fallbackActorId : undefined,
      requireRecoveryEvidence: requiredRecoveryWorkflows.includes(workflowPath),
      recoveryRequiresFullJob: index === 0 && recoveryRequiresFullJob})));
  const runs = states.filter((state) => state.run).map((state) => state.run.id);
  if (new Set(runs).size !== runs.length) refuse("Different qualification workflows claim the same run identity.");
  return states;
}

export async function qualify(github, expected, options = {}) {
  return (await qualifyWorkflows(github, expected, "", options))[0];
}

export async function qualifyWorkflows(github, expected, additional = "", {
  waitMinutes = 30, now = Date.now, sleep = delay, fallbackActorId, requiredRecoveryWorkflows, recoveryRequiresFullJob,
} = {}) {
  const where = identity(expected);
  const workflows = qualificationWorkflows(where.workflowPath, additional);
  if (!Number.isInteger(waitMinutes) || waitMinutes < 0 || waitMinutes > 120)
    refuse("wait-minutes must be a whole number from 0 to 120.");
  const deadline = now() + waitMinutes * 60000;
  for (;;) {
    const selections = await checkWorkflowStates(github, where, workflows,
      {fallbackActorId, requiredRecoveryWorkflows, recoveryRequiresFullJob,
        timeout: waitMinutes === 0 ? 60000 : Math.min(60000, Math.max(1, deadline - now()))});
    if (selections.every((selection) => selection.state === "qualified")) {
      const receipts = selections.map(({run, recovered}, index) => receipt({schema_version: 1, ...where, event: run.event,
        workflowPath: workflows[index], run_id: run.id, run_attempt: run.run_attempt, run_number: run.run_number,
        run_started_at: run.run_started_at, recovered}));
      return receipts;
    }
    // A run GitHub has not listed yet, seconds after its push, waits like a pending one.
    const failed = selections.findIndex((selection) => !["qualified", "pending", "missing"].includes(selection.state));
    const blocked = failed >= 0 ? failed : selections.findIndex((selection) => selection.state !== "qualified");
    if (failed >= 0 || now() >= deadline)
      refuse(`No qualification: ${workflows.length > 1 ? workflows[blocked] + ": " : ""}${selections[blocked].reason}`);
    await sleep(Math.min(30000, deadline - now()));
  }
}

export function receipt(value) {
  if (value?.schema_version !== 1 || ![value.run_id, value.run_attempt, value.run_number].every(positive) || !timestamp(value.run_started_at))
    refuse("The qualification receipt has malformed run or attempt identity.");
  return {...identity(value), schema_version: 1, run_id: value.run_id, run_attempt: value.run_attempt,
    run_number: value.run_number, run_started_at: value.run_started_at,
    ...(value.recovered === true ? {recovered: true} : {})};
}

export async function recheck(github, qualified, {fallbackActorId, recoveryRequiresFullJob} = {}) {
  const expected = receipt(qualified);
  const where = fallbackActorId ? {...expected, event: "push"} : expected;
  const requiredRecoveryWorkflows = expected.recovered ? [expected.workflowPath] : [];
  const current = await qualify(github, where,
    {waitMinutes: 0, fallbackActorId, requiredRecoveryWorkflows, recoveryRequiresFullJob});
  if (["event", "run_id", "run_attempt", "run_number", "run_started_at"].some((key) => current[key] !== expected[key]))
    refuse("A newer run or attempt replaced the qualification receipt.");
  return current;
}

export function selectArtifacts(listed, qualified, names, now = Date.now()) {
  const run = receipt(qualified);
  if (!Number.isSafeInteger(listed?.total_count) || listed.total_count < 0 || listed.total_count > 100 ||
      !Array.isArray(listed.artifacts) || listed.artifacts.length !== listed.total_count)
    refuse("The artifact inventory is malformed or truncated.");
  let total = 0;
  return names.map((name) => {
    const matches = listed.artifacts.filter((artifact) => artifact.name === name);
    for (const artifact of matches) {
      if (!positive(artifact.id) || !positive(artifact.size_in_bytes) || artifact.size_in_bytes > limits.fileBytes ||
          !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? "") || !timestamp(artifact.created_at) || !timestamp(artifact.expires_at) ||
          artifact.workflow_run?.id !== run.run_id || artifact.workflow_run?.head_sha !== run.sha || artifact.workflow_run?.head_branch !== run.branch)
        refuse("Artifact identity, ownership, size or digest is malformed.");
    }
    const fresh = matches.filter((artifact) => Date.parse(artifact.created_at) >= Date.parse(run.run_started_at));
    if (fresh.length !== 1 || fresh[0].expired !== false || Date.parse(fresh[0].expires_at) <= now)
      refuse(`Artifact ${name} of the qualified attempt is missing, repeated, stale or expired.`);
    total += fresh[0].size_in_bytes;
    if (total > limits.totalBytes) refuse("The selected artifact bytes exceed their bound.");
    return fresh[0];
  });
}

export async function downloadArtifact(github, repository, artifact, destination, transport = {}) {
  const route = `/repos/${repository}/actions/artifacts/${artifact.id}/zip`;
  const source = transport.apiUrl ? client(transport.token ?? "", transport.apiUrl, {retryReads: github.retryReads}) : github;
  const options = {timeout: 900000};
  const store = (response) => storeArtifact(response, artifact, destination, source.retryReads);
  const receive = async (response) => {
    if (![301, 302, 303, 307, 308].includes(response.status)) return store(response);
    const location = response.headers.get("location");
    await response.body?.cancel();
    const url = transportUrl(location);
    if (source.retryReads)
      return client("", url.origin, {retryReads: true}).read(url.href, options, store);

    let stored;
    try { stored = await fetch(url, {redirect: "error", signal: AbortSignal.timeout(options.timeout)}); }
    catch { refuse("Artifact storage transport did not complete.", { upstreamReason: "github-transport" }); }
    return store(stored);
  };
  if (source.retryReads) await source.read(route, options, receive);
  else await receive(await source.request("GET", route, options));
}

async function storeArtifact(response, artifact, destination, retryReads) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    refuse(
      "Artifact download failed.",
      response.status >= 500 && response.status < 600 ? { upstreamReason: "github-5xx" } : undefined,
    );
  }
  const hash = createHash("sha256");
  let size = 0;
  const output = openSync(destination, "wx", 0o600);
  let complete = false;
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > artifact.size_in_bytes) refuse("Artifact download exceeds its recorded size.");
      hash.update(chunk);
      let written = 0;
      while (written < chunk.length) written += writeSync(output, chunk, written, chunk.length - written);
    }
    if (size !== artifact.size_in_bytes || artifact.digest !== `sha256:${hash.digest("hex")}`)
      refuse("Artifact bytes differ from their recorded size or digest.");
    complete = true;
  } catch (error) {
    if (error instanceof ReleaseError || retryReads) throw error;
    refuse("Artifact streaming did not complete.", { upstreamReason: "github-transport" });
  } finally {
    closeSync(output);
    if (!complete) rmSync(destination, {force: true});
  }
}

function extract(archive, folder) {
  const script = `
import os, re, stat, sys, zipfile
archive, folder, max_files, max_file, max_total = sys.argv[1:]
with zipfile.ZipFile(archive) as z:
    entries = z.infolist()
    if len(entries) > int(max_files) or sum(i.file_size for i in entries) > int(max_total):
        sys.exit("artifact inventory exceeds its bounds")
    for info in entries:
        mode = info.external_attr >> 16
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+-]{0,199}", info.filename) or info.is_dir() or (mode and not stat.S_ISREG(mode)) or info.file_size > int(max_file):
            sys.exit("artifact entries must be bounded regular top-level files")
        target = os.path.join(folder, info.filename)
        with z.open(info) as source, open(target, "xb") as sink:
            size = 0
            while chunk := source.read(1048576):
                size += len(chunk)
                if size > info.file_size:
                    sys.exit("artifact member exceeds its declared size")
                sink.write(chunk)
        if mode & stat.S_IXUSR:
            os.chmod(target, 0o700)
`;
  const result = spawnSync("python3", ["-I", "-c", script, archive, folder,
    String(limits.files), String(limits.fileBytes), String(limits.totalBytes)], {encoding: "utf8", timeout: 900000});
  if (result.error || result.status !== 0) refuse("Artifact extraction refused unsafe or malformed entries.");
}

async function jobArtifactUploads(github, repository, job) {
  const route = `/repos/${repository}/actions/jobs/${job.id}/logs`;
  const receive = async (response) => {
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      refuse(`Could not verify OCI uploads for job ${job.id} (HTTP ${response.status}).`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 32 * 1024 * 1024) refuse(`The OCI upload evidence for job ${job.id} exceeds its size bound.`);
      chunks.push(chunk);
    }
    if (size === 0) refuse(`The OCI upload evidence for job ${job.id} is empty.`);
    const log = Buffer.concat(chunks).toString("utf8");
    return [...log.matchAll(/^\S+ Pushed OCI artifact ([A-Za-z0-9._-]+) \([^\r\n]*\): (\S+@sha256:[a-f0-9]{64})\r?$/gm)];
  };
  return github.read(route, {}, async (response) => {
    if (response.status !== 302) return receive(response);
    const location = response.headers.get("location");
    await response.body?.cancel();
    const url = transportUrl(location);
    // The signed log URL needs no API token.
    return client("", url.origin, {retryReads: github.retryReads}).read(url.href, {}, receive);
  });
}

function qualifiedOciLookup(github, run) {
  const attempts = new Map();
  const fallback = [];
  const route = `/repos/${run.repository}/actions/runs/${run.run_id}/attempts`;
  async function readAttempt(attempt) {
    const details = await github.json("GET", `${route}/${attempt}`);
    if (!sameRunSource(details, run) || details.id !== run.run_id ||
        details.run_number !== run.run_number || details.run_attempt !== attempt ||
        details.status !== "completed" || !timestamp(details.run_started_at) ||
        (attempt === run.run_attempt && details.run_started_at !== run.run_started_at))
      refuse(`OCI artifact evidence differs from the qualified run at attempt ${attempt}.`);
    const started = Date.parse(details.run_started_at);
    const uploads = new Map();
    const seen = new Set();
    const pageSize = 100;
    let count;
    for (let page = 1; page === 1 || seen.size < count; page++) {
      const listed = await github.json("GET", `${route}/${attempt}/jobs?per_page=${pageSize}&page=${page}`);
      if (page === 1) count = listed?.total_count;
      if (!positive(count) || listed.total_count !== count || !Array.isArray(listed.jobs) ||
          listed.jobs.length !== Math.min(pageSize, count - seen.size))
        refuse(`The OCI job inventory for attempt ${attempt} is malformed or incomplete.`);
      for (const job of listed.jobs) {
        if (!positive(job?.id) || seen.has(job.id) || job.run_id !== run.run_id ||
            job.run_attempt !== attempt || job.head_sha !== run.sha || job.status !== "completed" ||
            typeof job.conclusion !== "string" || !timestamp(job.completed_at))
          refuse(`The OCI job inventory for attempt ${attempt} contains invalid job evidence.`);
        seen.add(job.id);
        // GitHub can report carried-over jobs under the newer attempt with their original completion time.
        if (job.conclusion === "skipped" || Date.parse(job.completed_at) < started) continue;
        const records = await jobArtifactUploads(github, run.repository, job);
        for (const [, name, reference] of records) {
          if (!uploads.has(name)) uploads.set(name, []);
          uploads.get(name).push({reference, successful: job.conclusion === "success"});
        }
      }
    }
    return {started: details.run_started_at, uploads};
  }
  const evidence = (attempt) => {
    if (!attempts.has(attempt)) attempts.set(attempt, readAttempt(attempt));
    return attempts.get(attempt);
  };
  async function inspect(options) {
    const {nameOrDigest: name, runAttempt} = options;
    if (runAttempt === 1 || name.startsWith("sha256:")) return inspectOciArtifact(options);
    const missing = [];
    for (let attempt = runAttempt; attempt >= 1; attempt--) {
      const older = attempt < runAttempt;
      const recorded = older ? await evidence(attempt) : null;
      const lookup = {...options, runAttempt: attempt, allowMissing: true,
        minCreatedAt: recorded?.started ?? options.minCreatedAt};
      const artifact = await inspectOciArtifact(lookup);
      if (artifact) {
        if (older) {
          const uploads = recorded.uploads.get(name);
          if (uploads?.length !== 1 || !uploads[0].successful || uploads[0].reference !== artifact.reference)
            refuse(`Artifact ${name} has no matching successful OCI upload in attempt ${attempt}.`);
          fallback.push({lookup, missing, digest: artifact.digest});
        }
        return artifact;
      }
      if ((await evidence(attempt)).uploads.has(name))
        refuse(`Artifact ${name} was uploaded in attempt ${attempt}, but its GHCR manifest is missing.`);
      missing.push(lookup);
    }
    refuse(`Artifact ${name} was not found in GHCR for run ${run.run_id} through attempt ${runAttempt}.`);
  }
  async function confirm() {
    for (const {lookup, missing, digest} of fallback) {
      for (const newer of missing) {
        if (await inspectOciArtifact(newer))
          refuse(`A newer OCI artifact ${newer.nameOrDigest} appeared during transfer.`);
      }
      if ((await inspectOciArtifact(lookup))?.digest !== digest)
        refuse(`OCI artifact ${lookup.nameOrDigest} changed during transfer.`);
    }
  }
  return {inspect, confirm};
}

export async function transferArtifacts(github, qualified, text, destination, transport = {}) {
  const names = artifactNames(text);
  if (!names.length) refuse("At least one qualified artifact must be named.");
  const options = {fallbackActorId: transport.fallbackActorId};
  const run = await recheck(github, qualified, options);
  const useOci = transport.private ?? repositoryIsPrivate(transport.env ?? process.env);
  if (useOci) {
    const lookup = qualifiedOciLookup(github, run);
    const transferred = await pullOciArtifacts({
      repository: run.repository,
      sha: run.sha,
      branch: run.branch,
      runId: run.run_id,
      runAttempt: run.run_attempt,
      minCreatedAt: run.run_started_at,
      names,
      destination,
      topLevelOnly: true,
      token: transport.token || transport.githubToken,
      actor: transport.actor ?? process.env.GITHUB_ACTOR ?? "x-access-token",
      registryUrl: transport.registryUrl ?? process.env.NDDEV_CI_OCI_REGISTRY_URL,
      retryReads: github.retryReads,
      inspect: lookup.inspect,
      recheckAfter: async () => {
        await lookup.confirm();
        await recheck(github, run, options);
      },
    });
    return { schema_version: 1, qualification: run, artifacts: transferred.artifacts, files: transferred.files };
  }
  const listed = await github.json("GET", `/repos/${run.repository}/actions/runs/${run.run_id}/artifacts?per_page=100`);
  const selected = selectArtifacts(listed, run, names);
  const stage = mkdtempSync(path.join(path.dirname(destination), ".checked-artifacts-"));
  const files = [];
  try {
    for (const artifact of selected) {
      const archive = `${stage}-${artifact.id}.zip`;
      try { await downloadArtifact(github, run.repository, artifact, archive, transport); extract(archive, stage); }
      finally { rmSync(archive, {force: true}); }
    }
    let total = 0;
    const seen = new Set();
    for (const name of readdirSync(stage).sort()) {
      const file = path.join(stage, name), stat = statSync(file), folded = name.toLowerCase();
      if (seen.has(folded) || !stat.isFile() || !positive(stat.size) || files.length >= limits.files || (total += stat.size) > limits.totalBytes)
        refuse("Transferred files are empty, repeated or exceed their inventory bound.");
      seen.add(folded);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      files.push({name, size: stat.size, sha256: hash.digest("hex"), path: path.join(destination, name)});
    }
    await recheck(github, run, options);
    renameSync(stage, destination);
    return {schema_version: 1, qualification: run, artifacts: selected.map(({id, name, digest}) => ({id, name, digest})), files};
  } finally { rmSync(stage, {recursive: true, force: true}); }
}
