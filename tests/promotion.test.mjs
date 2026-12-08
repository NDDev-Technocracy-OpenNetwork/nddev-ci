import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { main as promote } from "../actions/promote/run.mjs";
import { comparisonPageSize, selectPromotion } from "../lib/promotion.mjs";
import { client, qualify, recheck } from "../lib/qualification.mjs";
import { ReleaseError } from "../lib/release.mjs";

const repository = "fixture/library";
const workflowPath = ".github/workflows/ci.yml";
const sha = (n) => n.toString(16).padStart(40, "0");

const writer = fileURLToPath(new URL("../actions/protected-git/run.sh", import.meta.url));
const linuxWriter = {skip: process.platform !== "linux" && "The protected Git writer runs on Linux."};

function handoff(t, {stalled = "", mode = "promote", missing = "", failBlobFetch = false} = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "promotion-writer-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const trace = path.join(directory, "trace");
  const output = path.join(directory, "output");
  writeFileSync(path.join(directory, "git"), `#!/usr/bin/env bash
set -euo pipefail
[ -z "\${KEY+x}" ]
printf '%s\\n' "$*" >> "$TRACE"
if [ "$1" = init ]; then mkdir -p -- "\${!#}"; fi
if [ "$1" = "$STALLED" ]; then sleep 2; fi
if [ "$1" = fetch ]; then printf '%s\\n' "$GIT_SSH_COMMAND" >> "$TRACE"; fi
if [ "$1" = merge-base ]; then exit 1; fi
if [ "$1" = rev-list ] && [ -n "$MISSING" ]; then printf '?%s\\n' "$MISSING"; fi
if [[ "$*" == *" --stdin "* ]]; then
  cat >> "$TRACE"
  [ "$FAIL_BLOB_FETCH" = false ]
fi
if [[ "$*" == *" --refetch "* ]] && [ "$STALLED" = refetch ]; then sleep 2; fi
`, {mode: 0o700});
  writeFileSync(path.join(directory, "timeout"), `#!/usr/bin/env bash
set -euo pipefail
[ "$1" = --kill-after=5s ]
case "$2" in
120s | 600s) ;;
*) exit 2 ;;
esac
printf 'timeout %s\\n' "$*" >> "$TRACE"
shift 2
exec /usr/bin/timeout --kill-after=1s 0.5s "$@"
`, {mode: 0o700});
  const result = spawnSync("bash", [writer], {
    cwd: directory,
    encoding: "utf8",
    timeout: 6000,
    env: {...process.env, PATH: `${directory}:${process.env.PATH}`, TRACE: trace,
      STALLED: stalled, MISSING: missing, FAIL_BLOB_FETCH: String(failBlobFetch), GITHUB_OUTPUT: output,
      OPERATION: mode, SHA: sha(1), TARGET: "main", REPOSITORY: repository,
      NUMBER: "23", HEAD_BRANCH: "topic",
      RUNNER_TEMP: directory, KEY: "fixture\n-----END OPENSSH PRIVATE KEY-----"},
  });
  return {...result, commands: readFileSync(trace, "utf8"),
    output: existsSync(output) ? readFileSync(output, "utf8") : ""};
}

test("the promotion writer fetches and pushes the exact checked ref without force", linuxWriter, (t) => {
  const result = handoff(t);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.commands, /-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3/);
  assert.ok(result.commands.includes(`fetch -q --filter=blob:none origin ${sha(1)} +refs/heads/main:refs/remotes/origin/main\n`));
  assert.ok(result.commands.includes(`push --porcelain origin ${sha(1)}:refs/heads/main\n`));
  assert.doesNotMatch(result.commands, /--stdin/);
});

test("missing writer key guidance follows the selected environment", linuxWriter, (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "promotion-no-key-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const summary = path.join(directory, "summary");
  const output = path.join(directory, "output");
  for (const [environment, location] of [
    ["", "as a repository secret"],
    ["promotion", "in the **promotion** environment"],
  ]) {
    writeFileSync(summary, "");
    writeFileSync(output, "");
    const result = spawnSync("bash", [writer], {
      cwd: directory,
      encoding: "utf8",
      timeout: 6000,
      env: {...process.env, OPERATION: "promote", KEY: "", KEY_ENVIRONMENT: environment,
        SHA: sha(1), TARGET: "main", REPOSITORY: repository,
        GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output},
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(readFileSync(output, "utf8"), "failure-reason=missing-promotion-key\n");
    assert.ok(readFileSync(summary, "utf8").endsWith(
      `Configure **PROMOTION_KEY** ${location}, or enroll an external trusted writer.\n`,
    ));
  }
});

const fallbackLog = /^Protected Git fetch fallback after the missing blob fetch failed\.$/gm;

test("a successful blob fetch keeps the protected writer on the fast path", linuxWriter, (t) => {
  for (const mode of ["promote", "merge"]) {
    const result = handoff(t, {mode, missing: sha(2)});
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.commands, /^timeout --kill-after=5s 120s git fetch .* --stdin origin$/m);
    assert.ok(result.commands.includes(`\n${sha(2)}\n`), "the fetch receives the missing blob ID");
    assert.doesNotMatch(result.commands, /--refetch/);
    assert.doesNotMatch(result.stdout, fallbackLog);
    assert.equal(result.output, "");
  }
});

function localWriterRepository(t, prefix, extraEnv = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const source = path.join(directory, "source");
  const env = {...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...extraEnv};
  const git = (...args) => execFileSync("git", args, {cwd: directory, env, encoding: "utf8"}).trim();
  git("init", "-q", "-b", "main", source);
  const sourceGit = (...args) => git("-C", source, ...args);
  sourceGit("config", "user.name", "Promotion fixture");
  sourceGit("config", "user.email", "fixture@example.invalid");
  sourceGit("config", "uploadpack.allowFilter", "true");
  return {directory, source, env, sourceGit};
}

test("promotion falls back for blobs reachable only through a merge parent", linuxWriter, (t) => {
  // A server can advertise commits while refusing requests for unadvertised objects.
  const {directory, source, env, sourceGit} = localWriterRepository(t, "promotion-partial-clone-", {
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "protocol.version", GIT_CONFIG_VALUE_0: "0",
  });
  sourceGit("commit", "-q", "--allow-empty", "-m", "Base");
  sourceGit("switch", "-q", "-c", "scoped");
  writeFileSync(path.join(source, "scoped.txt"), "Only the scoped parent has this file.\n");
  sourceGit("add", "scoped.txt");
  sourceGit("commit", "-q", "-m", "Scoped file");
  const blob = sourceGit("rev-parse", "HEAD:scoped.txt");
  sourceGit("switch", "-q", "-c", "dev", "main");
  sourceGit("merge", "-q", "-s", "ours", "--no-ff", "-m", "Retain the scoped parent", "scoped");
  const checked = sourceGit("rev-parse", "HEAD");

  const realGit = execFileSync("sh", ["-c", "command -v git"], {env, encoding: "utf8"}).trim();
  writeFileSync(path.join(directory, "git"), `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = remote ] && [ "$2" = add ]; then
  exec "$REAL_GIT" remote add origin "$FIXTURE_ORIGIN"
fi
if [ "$1" = push ]; then
  [ "$(GIT_NO_LAZY_FETCH=1 "$REAL_GIT" cat-file -t "$EXPECTED_BLOB")" = blob ]
fi
exec "$REAL_GIT" "$@"
`, {mode: 0o700});
  const result = spawnSync("bash", [writer], {
    cwd: directory,
    encoding: "utf8",
    timeout: 30000,
    env: {...env, PATH: `${directory}:${env.PATH}`, REAL_GIT: realGit,
      FIXTURE_ORIGIN: pathToFileURL(source).href, EXPECTED_BLOB: blob,
      OPERATION: "promote", SHA: checked, TARGET: "main", REPOSITORY: repository,
      RUNNER_TEMP: directory, KEY: "fixture\n-----END OPENSSH PRIVATE KEY-----"},
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.match(fallbackLog)?.length, 1);
  assert.equal(sourceGit("rev-parse", "main"), checked);
});

test("a stalled full fetch fallback fails at its own deadline without pushing", linuxWriter, (t) => {
  const result = handoff(t, {stalled: "refetch", missing: sha(2), failBlobFetch: true});
  assert.equal(result.status, 124, result.stdout + result.stderr);
  assert.equal(result.stdout.match(fallbackLog)?.length, 1);
  assert.match(result.commands, /^timeout --kill-after=5s 600s git fetch -q --refetch --no-filter origin /m);
  assert.doesNotMatch(result.commands, /^push /m);
  assert.equal(result.output, "failure-reason=protected-git-failed\n");
});

test("the merge writer merges the exact checked head and pushes the resulting commit without force", linuxWriter, (t) => {
  const result = handoff(t, {mode: "merge"});
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.commands.includes(`fetch -q --filter=blob:none origin +refs/heads/main:refs/remotes/origin/main ${sha(1)}\n`));
  assert.ok(result.commands.includes(`merge -q --no-ff --no-edit -m Merge pull request #23 from ${repository}/topic ${sha(1)}\n`));
  assert.ok(result.commands.includes("push -q origin HEAD:refs/heads/main\n"));
});

for (const operation of ["fetch", "push"]) {
  test(`a stalled promotion ${operation} fails with a bounded, named error`, linuxWriter, (t) => {
    const result = handoff(t, {stalled: operation});
    assert.equal(result.status, 124, result.stdout + result.stderr);
    assert.ok(result.stdout.includes(`::error title=Protected git ${operation} failed::`));
    if (operation === "fetch") assert.doesNotMatch(result.commands, /^push /m);
    assert.doesNotMatch(result.stdout, /^main is at /m);
  });
}

const started = new Date(Date.now() - 10000).toISOString();
let id = 0;
const run = (head, fields = {}) => ({id: ++id, run_number: id, run_attempt: 1, head_sha: head, head_branch: "dev",
  event: "push", path: workflowPath, status: "completed", conclusion: "success", run_started_at: started,
  repository: {full_name: repository}, head_repository: {full_name: repository}, ...fields});

// The external GitHub branch/comparison and exact-source workflow-run contract.
function api({ahead, behind = 0, runs = {}}) {
  const calls = [];
  return {calls, json: async (method, route) => {
    calls.push(route);
    const source = ahead.at(-1) ?? sha(0);
    if (route === "/repos/" + repository + "/branches/dev") return {name: "dev", commit: {sha: source}};
    if (route === "/repos/" + repository + "/branches/main") return {name: "main", commit: {sha: sha(0)}};
    if (route.startsWith("/repos/" + repository + "/compare/" + sha(0) + "..." + source)) {
      const page = Number(new URL(route, "https://api.invalid").searchParams.get("page"));
      return {ahead_by: ahead.length, behind_by: behind, total_commits: ahead.length,
        base_commit: {sha: sha(0)}, merge_base_commit: {sha: sha(0)},
        commits: ahead.slice((page - 1) * comparisonPageSize, page * comparisonPageSize).map((value) => ({sha: value}))};
    }
    const parameters = new URL(route, "https://api.invalid").searchParams;
    const head = parameters.get("head_sha");
    const listed = (runs[head] ?? []).filter(run => !parameters.has("event") || run.event === parameters.get("event"));
    return {total_count: listed.length, workflow_runs: listed};
  }};
}

const select = (github) => selectPromotion(github, {repository, workflowPath});

test("main moves to the newest dev commit whose push check passed", async () => {
  const github = api({ahead: [sha(1), sha(2), sha(3)], runs: {[sha(1)]: [run(sha(1))], [sha(3)]: [run(sha(3))]}});
  const result = await select(github);
  assert.equal(result.state, "ready");
  assert.equal(result.sha, sha(3));
  assert.equal(github.calls.filter(route => route.includes("/actions/workflows/")).length, 1, "it stops at the first passed commit from the newest");
});

test("a newer failed or running check is passed over for an older passed commit", async () => {
  const github = api({ahead: [sha(1), sha(2), sha(3)], runs: {
    [sha(1)]: [run(sha(1))],
    [sha(2)]: [run(sha(2), {conclusion: "failure"})],
    [sha(3)]: [run(sha(3), {status: "in_progress", conclusion: null})],
  }});
  const result = await select(github);
  assert.equal(result.sha, sha(1));
  assert.deepEqual(result.skipped.map((s) => s.state), ["pending", "failed"]);
});

test("an older passed attempt does not stand in for a newer failed one of the same commit", async () => {
  const passed = run(sha(2));
  const github = api({ahead: [sha(1), sha(2)], runs: {
    [sha(1)]: [run(sha(1))],
    [sha(2)]: [passed, {...passed, run_attempt: 2, conclusion: "failure"}],
  }});
  assert.equal((await select(github)).sha, sha(1));
});

test("nothing to promote and nothing checked are their own states", async () => {
  assert.equal((await select(api({ahead: []}))).state, "current");
  assert.equal((await select(api({ahead: [sha(1)], runs: {}}))).state, "unchecked");
});

function recoveryApi(history, {current = history[0], complete = true, conclusion = "success"} = {}) {
  const github = api({ahead: [sha(1)]});
  const json = github.json;
  github.json = async (method, route) => {
    const url = new URL(route, "https://api.invalid");
    if (url.pathname.endsWith("/workflows/ci.yml/runs") && !url.searchParams.has("head_sha")) {
      const offset = (Number(url.searchParams.get("page")) - 1) * 100;
      return {total_count: history.length + (complete ? 0 : 1), workflow_runs: history.slice(offset, offset + 100)};
    }
    if (url.pathname.endsWith(`/actions/runs/${current.id}`)) return current;
    if (url.pathname.endsWith(`/actions/runs/${current.id}/attempts/1/jobs`)) {
      return {total_count: 1, jobs: [{id: 100, name: "check / full check", head_sha: current.head_sha,
        run_id: current.id, run_attempt: 1, status: "completed", conclusion}]};
    }
    return json(method, route);
  };
  return github;
}

test("promotion recovers a missing exact push from the complete workflow inventory", async () => {
  const passed = run(sha(1));
  const history = [passed, ...Array.from({length: 100}, () => run(sha(2)))];
  const result = await select(recoveryApi(history));
  assert.equal(result.state, "ready");
  assert.equal(result.sha, sha(1));
  assert.equal(result.run_id, passed.id);
});

test("promotion recovery respects an applicable newer failure or pending run", async () => {
  const passed = run(sha(1));
  for (const current of [run(sha(1), {conclusion: "failure"}),
    run(sha(1), {status: "in_progress", conclusion: null})]) {
    const result = await select(recoveryApi([current, passed]));
    assert.equal(result.state, "unchecked");
    assert.equal(result.skipped[0].state, current.status === "completed" ? "failed" : "pending");
  }
});

test("promotion recovery refuses an incomplete inventory or a changed attempt", async () => {
  const passed = run(sha(1));
  await assert.rejects(select(recoveryApi([passed], {complete: false})), /inventory .*incomplete/i);
  await assert.rejects(select(recoveryApi([passed], {current: {...passed, run_attempt: 2}})),
    /attempt .*changed/i);
});

test("promotion recovery requires the recovered attempt's own successful full job", async () => {
  const result = await select(recoveryApi([run(sha(1))], {conclusion: "skipped"}));
  assert.equal(result.state, "unchecked");
  assert.equal(result.skipped[0].state, "failed");
});

test("main ahead of dev and malformed input are refused", async () => {
  await assert.rejects(select(api({ahead: [sha(1)], behind: 1})), /only moves main forward/);
  await assert.rejects(selectPromotion(api({ahead: []}), {repository, workflowPath, source: "dev", target: "dev"}), /two different/);
  await assert.rejects(selectPromotion(api({ahead: []}), {repository: "bad", workflowPath}), /exact repository/);
});

test("promotion requires every workflow for the exact commit and its newest attempt", async () => {
  for (const state of ["missing", "pending", "failed", "qualified"]) {
    const github = api({ahead: [sha(2)], runs: {[sha(2)]: [run(sha(2))]}});
    const original = github.json;
    github.json = async (method, route) => {
      if (!route.includes("/workflows/portable.yml/")) return original(method, route);
      let runs = [run(sha(2), {path: ".github/workflows/portable.yml"})];
      if (state === "missing") runs = [];
      if (state === "pending") runs[0] = {...runs[0], status: "in_progress", conclusion: null};
      if (state === "failed") runs = [runs[0], {...runs[0], run_attempt: 2, conclusion: "failure"}];
      return {total_count: runs.length, workflow_runs: runs};
    };
    const result = await selectPromotion(github, {repository, workflowPath, requiredWorkflows: "portable.yml"});
    assert.equal(result.state, state === "qualified" ? "ready" : "unchecked", state);
  }
});

test("a history beyond the old 250-commit limit selects the newest exact qualified source", async () => {
  const ahead = Array.from({length: 251}, (_, n) => sha(n + 1));
  const github = api({ahead, runs: {[ahead.at(-1)]: [run(ahead.at(-1))]}});
  const result = await select(github);
  assert.equal(result.sha, ahead.at(-1));
  assert.deepEqual(github.calls.filter(route => route.includes("/compare/")).map(route =>
    Number(new URL(route, "https://api.invalid").searchParams.get("page"))), [1, 3]);
  assert.equal(github.calls.filter(route => route.includes("/actions/workflows/")).length, 1);
});

test("older comparison pages are searched without truncating the qualified fallback", async () => {
  const ahead = Array.from({length: 251}, (_, n) => sha(n + 1));
  const github = api({ahead, runs: {[ahead[49]]: [run(ahead[49])]}});
  assert.equal((await select(github)).sha, ahead[49]);
  assert.deepEqual(github.calls.filter(route => route.includes("/compare/")).map(route =>
    Number(new URL(route, "https://api.invalid").searchParams.get("page"))), [1, 3, 2]);
  assert.equal(github.calls.filter(route => route.includes("/branches/")).length, 2);
});

async function listen(t, handler) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("the promotion action retries an interrupted API page and chooses the qualified commit", async (t) => {
  const ahead = Array.from({length: 251}, (_, n) => sha(n + 1));
  const github = api({ahead, runs: {[ahead.at(-1)]: [run(ahead.at(-1))]}});
  const requests = [];
  let pageAttempts = 0;
  const url = await listen(t, async (request, response) => {
    requests.push(request.method);
    if (request.url.endsWith("&page=3") && ++pageAttempts === 1) {
      request.socket.destroy();
      return;
    }
    response.end(JSON.stringify(await github.json(request.method, request.url)));
  });
  const directory = mkdtempSync(path.join(tmpdir(), "promotion-api-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const output = path.join(directory, "output");
  await promote({
    "INPUT_GITHUB-TOKEN": "fixture",
    GITHUB_API_URL: url,
    GITHUB_REPOSITORY: repository,
    GITHUB_OUTPUT: output,
  });
  assert.equal(readFileSync(output, "utf8"), `state=ready\nsha=${ahead.at(-1)}\n`);
  assert.equal(pageAttempts, 2);
  assert.ok(requests.every((method) => method === "GET"));
});

test("promotion reads retry interrupted bodies and report the final cause when recovery fails", async (t) => {
  let partial = 0, gateway = 0, broken = 0;
  const url = await listen(t, (request, response) => {
    if (request.url === "/partial") {
      if (++partial === 1) {
        response.writeHead(200, {"Content-Length": 100});
        response.write('{"truncated":', () => request.socket.destroy());
      } else response.end('{"complete":true}');
    } else if (request.url === "/gateway") {
      response.writeHead(++gateway < 3 ? 502 : 504).end();
    } else {
      broken++;
      request.socket.destroy();
    }
  });
  const github = client("fixture", url, {retryReads: true});
  assert.deepEqual(await github.json("GET", "/partial"), {complete: true});
  assert.equal(partial, 2);
  await assert.rejects(github.json("GET", "/gateway"), /after 3 attempts \(HTTP 504\)/);
  assert.equal(gateway, 3);
  await assert.rejects(github.json("GET", "/broken"), /after 3 attempts \(UND_ERR_SOCKET\)/);
  assert.equal(broken, 3);
});

test("promotion does not retry writes, malformed JSON, authorization failures or rate limits", async (t) => {
  const calls = [];
  const url = await listen(t, (request, response) => {
    calls.push([request.method, request.url]);
    if (request.method === "POST") {
      request.socket.destroy();
    } else if (request.url === "/denied") {
      response.writeHead(403).end();
    } else if (request.url === "/limited") {
      response.writeHead(503, {"Retry-After": "30"}).end();
    } else response.end("{");
  });
  const github = client("fixture", url, {retryReads: true});
  await assert.rejects(github.json("POST", "/write"), /transport did not complete \(UND_ERR_SOCKET\)/);
  await assert.rejects(github.json("GET", "/denied"), /HTTP 403/);
  await assert.rejects(github.json("GET", "/limited"), /HTTP 503/);
  await assert.rejects(github.json("GET", "/malformed"), /malformed JSON/);
  assert.deepEqual(calls, [["POST", "/write"], ["GET", "/denied"], ["GET", "/limited"], ["GET", "/malformed"]]);
});

test("promotion does not start a retry after the request budget runs out", async (t) => {
  let attempts = 0;
  const url = await listen(t, () => { attempts++; });
  const github = client("fixture", url, {retryReads: true});
  await assert.rejects(github.json("GET", "/slow", {timeout: 120}), /after 1 attempt \(request timeout\)/);
  assert.equal(attempts, 1);
});

test("a timed-out first attempt leaves enough of the read budget to recover", async (t) => {
  let attempts = 0;
  const url = await listen(t, (request, response) => {
    if (++attempts === 2) response.end('{"recovered":true}');
  });
  const github = client("fixture", url, {retryReads: true});
  assert.deepEqual(await github.json("GET", "/temporary-delay", {timeout: 2000}), {recovered: true});
  assert.equal(attempts, 2);
});

test("incomplete, inconsistent and misanchored comparison pages refuse before qualification", async () => {
  for (const brokenPage of [1, 3]) for (const alter of [
    page => ({...page, total_commits: page.total_commits + 1}),
    page => ({...page, commits: []}),
    page => ({...page, base_commit: {sha: sha(9)}}),
    page => ({...page, commits: [{sha: sha(9)}]}),
  ]) {
    const ahead = Array.from({length: 251}, (_, n) => sha(n + 1));
    const github = api({ahead, runs: {[ahead.at(-1)]: [run(ahead.at(-1))]}});
    const read = github.json;
    github.json = async (method, route) => {
      const value = await read(method, route);
      return route.endsWith("&page=" + brokenPage) ? alter(value) : value;
    };
    await assert.rejects(select(github), /comparison/);
    assert.equal(github.calls.some(route => route.includes("/actions/workflows/")), false);
  }
});

test("workflow_dispatch runs do not qualify a branch push check", async () => {
  const commit = sha(1);
  const cancelled = run(commit, {conclusion: "cancelled"});
  const actor = {id: 27};
  const dispatch = run(commit, {event: "workflow_dispatch", display_title: "Manual run", actor, triggering_actor: actor});
  const expected = {repository, workflowPath, sha: commit, branch: "dev"};
  const github = api({ahead: [commit], runs: {[commit]: [cancelled, dispatch]}});
  assert.equal((await select(github)).state, "unchecked");
  await assert.rejects(qualify(github, expected, {waitMinutes: 0}), /No qualification/);
  const passedPush = run(commit);
  const withPush = api({ahead: [commit], runs: {[commit]: [cancelled, dispatch, passedPush]}});
  const proof = await qualify(withPush, expected, {waitMinutes: 0});
  assert.equal(proof.event, "push");
  assert.equal(proof.run_id, passedPush.id);
  assert.equal((await recheck(withPush, proof)).run_id, passedPush.id);
});

test("promotion validates a commit's prerelease-file before moving main", async (t) => {
  const commit = sha(1);
  const github = api({ahead: [commit], runs: {[commit]: [run(commit)]}});
  let stage = "2.0.0-alpha\n";
  let tags = [];
  const url = await listen(t, async (request, response) => {
    if (request.url === `/repos/${repository}/contents/.github/prerelease?ref=${commit}`) {
      if (stage === null) return response.writeHead(404).end();
      const buf = Buffer.from(stage);
      return response.end(JSON.stringify({type: "file", path: ".github/prerelease", encoding: "base64", size: buf.length, content: buf.toString("base64")}));
    }
    if (request.url === `/repos/${repository}/git/matching-refs/tags/v`) return response.end(JSON.stringify(tags));
    response.end(JSON.stringify(await github.json(request.method, request.url)));
  });
  const dir = mkdtempSync(path.join(tmpdir(), "promotion-prerelease-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const runPromote = (name) => promote({
    "INPUT_GITHUB-TOKEN": "fixture", "INPUT_PRERELEASE-FILE": ".github/prerelease",
    GITHUB_API_URL: url, GITHUB_REPOSITORY: repository, GITHUB_OUTPUT: path.join(dir, name),
  });
  const ok = await runPromote("ok");
  assert.equal(ok.state, "ready");
  assert.equal(ok.version, "2.0.0-alpha.1");

  tags = [{ref: "refs/tags/v2.0.0-beta.1", object: {type: "commit", sha: sha(9)}}];
  await assert.rejects(runPromote("regressed"), /not newer/);

  stage = "2.0.0-gamma\n";
  await assert.rejects(runPromote("malformed"), /-alpha, -beta or -rc/);

  stage = null;
  const graduate = await runPromote("graduate");
  assert.equal(graduate.state, "ready");
  assert.equal(graduate.version, "2.0.0");
});

// Commit-DAG contract fake for exact-SHA branch and compare API interactions.
function graphApi({parents, source, target, runs = {}, extraRuns = {}, onRoute}) {
  const calls = [];
  const ancestors = (start) => {
    const order = [];
    const seen = new Set([start]);
    for (const queue = [start]; queue.length;) {
      const current = queue.shift();
      order.push(current);
      for (const parent of parents[current] ?? []) {
        if (!seen.has(parent)) {
          seen.add(parent);
          queue.push(parent);
        }
      }
    }
    return {order, set: seen};
  };
  const state = {source, target};
  return {
    calls,
    state,
    json: async (method, route, options = {}) => {
      calls.push(route);
      if (onRoute) {
        const override = onRoute(route, state);
        if (override !== undefined) return override;
      }
      if (route === `/repos/${repository}/branches/dev`) return {name: "dev", commit: {sha: state.source}};
      if (route === `/repos/${repository}/branches/main`) return {name: "main", commit: {sha: state.target}};
      if (route.startsWith(`/repos/${repository}/compare/`)) {
        const url = new URL(route, "https://api.invalid");
        const [base, head] = url.pathname.split("/compare/")[1].split("...");
        const perPage = Number(url.searchParams.get("per_page") ?? comparisonPageSize);
        const page = Number(url.searchParams.get("page") ?? 1);
        if (!Object.hasOwn(parents, base) || !Object.hasOwn(parents, head)) {
          if (options.optional) return null;
          throw new ReleaseError("The API request failed with HTTP 404.");
        }
        const ancBase = ancestors(base);
        const ancHead = ancestors(head);
        const common = ancHead.order.filter((commit) => ancBase.set.has(commit));
        if (!common.length) {
          if (options.optional) return null;
          throw new ReleaseError("The API request failed with HTTP 404.");
        }
        const ahead = ancHead.order.filter((commit) => !ancBase.set.has(commit)).reverse();
        const behind = ancBase.order.filter((commit) => !ancHead.set.has(commit));
        const mergeBase = ancHead.set.has(base) ? base : ancBase.set.has(head) ? head : common[0];
        return {
          ahead_by: ahead.length,
          behind_by: behind.length,
          total_commits: ahead.length,
          base_commit: {sha: base},
          merge_base_commit: {sha: mergeBase},
          commits: ahead.slice((page - 1) * perPage, page * perPage).map((value) => ({sha: value})),
        };
      }
      const url = new URL(route, "https://api.invalid");
      const head = url.searchParams.get("head_sha");
      const workflow = url.pathname.split("/workflows/")[1]?.split("/")[0];
      const table = workflow === "ci.yml" ? runs : (extraRuns[workflow] ?? {});
      const listed = (table[head] ?? []).filter((item) => !url.searchParams.has("event") || item.event === url.searchParams.get("event"));
      return {total_count: listed.length, workflow_runs: listed};
    },
  };
}

const chain = (count) =>
  Object.fromEntries(Array.from({length: count + 1}, (_, i) => [sha(i), i ? [sha(i - 1)] : []]));

function serveGraph(t, github, custom) {
  return listen(t, async (request, response) => {
    if (custom && await custom(request, response)) return;
    const value = await github.json(request.method, request.url, {optional: true});
    if (value === null) {
      response.writeHead(404).end();
      return;
    }
    response.end(JSON.stringify(value));
  });
}

const runList = (workflow_runs) => ({total_count: workflow_runs.length, workflow_runs});

function serveRecovery(t, github, workflow, inventory, handleRun) {
  return serveGraph(t, github, (request, response) => {
    assert.equal(request.method, "GET");
    const route = new URL(request.url, "https://api.invalid");
    if (route.pathname.endsWith(`/workflows/${workflow}/runs`) && !route.searchParams.has("head_sha")) {
      response.end(JSON.stringify(runList(inventory())));
      return true;
    }
    return handleRun(route.pathname, response);
  });
}

test("promotion recovery checks for newer push evidence beside a trusted fallback", async (t) => {
  const commit = sha(1);
  const actor = {id: 27};
  const fallback = run(commit, {event: "workflow_dispatch", display_title: "Contour hosted fallback",
    actor, triggering_actor: actor});
  const newerPush = run(commit);
  const github = api({ahead: [commit], runs: {[commit]: [fallback]}});
  let history;
  const url = await serveRecovery(t, github, "ci.yml", () => history, (pathname, response) => {
    const selected = [fallback, newerPush].find(({id}) => pathname.endsWith(`/runs/${id}`) ||
      pathname.endsWith(`/runs/${id}/attempts/1/jobs`));
    if (!selected) return false;
    const result = pathname.endsWith("/jobs") ? {total_count: 1, jobs: [{
      id: 103, name: "check / full check", head_sha: commit, run_id: selected.id,
      run_attempt: 1, status: "completed", conclusion: "success",
    }]} : selected;
    response.end(JSON.stringify(result));
    return true;
  });
  const dir = mkdtempSync(path.join(tmpdir(), "promotion-recovery-fallback-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const [name, runs, selected] of [
    ["pending", [{...newerPush, status: "in_progress", conclusion: null}, fallback]],
    ["failed", [{...newerPush, conclusion: "failure"}, fallback]],
    ["push-passed", [newerPush, fallback], newerPush],
    ["fallback-only", [fallback], fallback],
    ["conflicting-fallback", [{...fallback, run_attempt: 2}]],
  ]) {
    history = runs;
    const output = path.join(dir, name);
    const env = {"INPUT_GITHUB-TOKEN": "fixture", NDDEV_BRANCH_FALLBACK_ACTOR_ID: String(actor.id),
      GITHUB_API_URL: url, GITHUB_REPOSITORY: repository, GITHUB_OUTPUT: output};
    if (name === "conflicting-fallback") {
      await assert.rejects(promote(env), /inventories disagree/);
      assert.equal(existsSync(output), false);
      continue;
    }
    const result = await promote(env);
    assert.equal(result.run_id, selected?.id, name);
    assert.equal(readFileSync(output, "utf8"), selected ? `state=ready\nsha=${commit}\n` : "state=unchecked\nsha=\n", name);
  }
});

test("promotion recovery refuses contradictory metadata with stable run IDs", async (t) => {
  const commit = sha(1);
  const older = run(commit);
  const newer = run(sha(2), {status: "in_progress", conclusion: null});
  const github = api({ahead: [commit]});
  let inventoryReads = 0;
  const inventory = () => [++inventoryReads === 1 ? newer : {...newer, head_sha: commit}, older];
  const url = await serveRecovery(t, github, "ci.yml", inventory, (pathname, response) => {
    if (pathname.endsWith(`/runs/${older.id}/attempts/1/jobs`)) {
      response.end(JSON.stringify({total_count: 1, jobs: [{id: 100, name: "check / full check",
        head_sha: commit, run_id: older.id, run_attempt: 1, status: "completed", conclusion: "success"}]}));
    } else if (pathname.endsWith(`/runs/${older.id}`)) {
      response.end(JSON.stringify(older));
    } else return false;
    return true;
  });
  const dir = mkdtempSync(path.join(tmpdir(), "promotion-recovery-conflict-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const output = path.join(dir, "output");
  await assert.rejects(promote({"INPUT_GITHUB-TOKEN": "fixture",
    GITHUB_API_URL: url, GITHUB_REPOSITORY: repository, GITHUB_OUTPUT: output}), /inventory changed/);
  assert.equal(existsSync(output), false);
});

test("promotion recovery preserves an additional workflow's own job contract", async (t) => {
  const commit = sha(1);
  const primary = run(commit);
  const additional = run(commit, {path: ".github/workflows/portable.yml"});
  const github = graphApi({parents: chain(1), source: commit, target: sha(0), runs: {[commit]: [primary]}});
  const url = await serveRecovery(t, github, "portable.yml", () => [additional], (pathname, response) => {
    if (pathname.endsWith(`/runs/${additional.id}/attempts/1/jobs`)) {
      response.end(JSON.stringify({total_count: 1, jobs: [{id: 101, name: "verify smoke",
        head_sha: commit, run_id: additional.id, run_attempt: 1, status: "completed", conclusion: "success"}]}));
    } else if (pathname.endsWith(`/runs/${additional.id}`)) {
      response.end(JSON.stringify(additional));
    } else return false;
    return true;
  });
  const dir = mkdtempSync(path.join(tmpdir(), "promotion-recovery-additional-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const output = path.join(dir, "output");
  await promote({"INPUT_GITHUB-TOKEN": "fixture", "INPUT_REQUIRED-WORKFLOWS": "portable.yml",
    GITHUB_API_URL: url, GITHUB_REPOSITORY: repository, GITHUB_OUTPUT: output});
  assert.equal(readFileSync(output, "utf8"), `state=ready\nsha=${commit}\n`);
});

async function assertPromoteBoundary(mode, env, out, expectedSha, onReady) {
  if (["source-advances", "recovered", "recovered-visible"].includes(mode)) {
    const result = await promote(env);
    assert.equal(result.state, "ready");
    assert.equal(result.sha, expectedSha);
    assert.equal(readFileSync(out, "utf8"), `state=ready\nsha=${expectedSha}\n`);
    onReady(result);
  } else if (["target-exact", "target-descendant"].includes(mode)) {
    const result = await promote(env);
    assert.equal(result.state, "current");
    assert.equal(result.sha, null);
    assert.equal(readFileSync(out, "utf8"), "state=current\nsha=\n");
    onReady(result);
  } else if (["target-moves", "target-diverged"].includes(mode)) {
    await assert.rejects(promote(env), (error) => error instanceof ReleaseError && /moved during promotion qualification/i.test(error.message));
    assert.equal(existsSync(out), false, "moving target blocks emitting ready output");
  } else {
    await assert.rejects(promote(env), /No qualification|replaced|inventories disagree/i);
    assert.equal(existsSync(out), false, "replaced check blocks emitting ready output");
  }
}

test("explicit empty sha keeps branch-head promotion selection unchanged", async () => {
  const github = api({ahead: [sha(1), sha(2), sha(3)], runs: {[sha(1)]: [run(sha(1))], [sha(3)]: [run(sha(3))]}});
  const result = await selectPromotion(github, {repository, workflowPath, sha: ""});
  assert.equal(result.state, "ready");
  assert.equal(result.sha, sha(3));
});

test("malformed sha inputs are rejected before any API call", async () => {
  const badValues = [
    "a".repeat(7),
    "a".repeat(39),
    "a".repeat(41),
    "A".repeat(40),
    "   ",
    ` ${sha(1)}`,
    `${sha(1)}\n`,
    "g".repeat(40),
    "dev",
    "HEAD",
    "../dev",
    null,
    123,
  ];
  for (const value of badValues) {
    const github = graphApi({parents: chain(0), source: sha(0), target: sha(0)});
    await assert.rejects(
      selectPromotion(github, {repository, workflowPath, sha: value}),
      /40-character|hexadecimal|SHA/i,
      `value=${JSON.stringify(value)}`,
    );
    assert.equal(github.calls.length, 0, `no API call for malformed sha=${JSON.stringify(value)}`);
  }
});

test("explicit sha ahead of target promotes that exact commit even when newer qualified commits exist on source", async () => {
  const github = graphApi({
    parents: chain(3),
    source: sha(3),
    target: sha(0),
    runs: {[sha(1)]: [run(sha(1))], [sha(2)]: [run(sha(2))], [sha(3)]: [run(sha(3))]},
  });
  const selected = await selectPromotion(github, {repository, workflowPath, sha: sha(2)});
  assert.equal(selected.state, "ready");
  assert.equal(selected.sha, sha(2));
  const workflowCalls = github.calls.filter((route) => route.includes("/actions/workflows/"));
  assert.equal(workflowCalls.length, 1);
  assert.ok(workflowCalls[0].includes(`head_sha=${sha(2)}`), "only the requested sha is qualified");
});

test("explicit sha equal to source head promotes directly without a source ancestry comparison", async () => {
  const github = graphApi({
    parents: chain(2),
    source: sha(2),
    target: sha(0),
    runs: {[sha(2)]: [run(sha(2))]},
  });
  const selected = await selectPromotion(github, {repository, workflowPath, sha: sha(2)});
  assert.deepEqual(
    [selected.state, selected.sha, github.calls.filter((route) => route.includes("/compare/"))],
    ["ready", sha(2), [`/repos/${repository}/compare/${sha(0)}...${sha(2)}?per_page=1`]],
  );
});

test("explicit sha already at or behind target is an idempotent current no-op", async () => {
  const parents = chain(3);
  const cases = [
    {name: "sha equals target and source", source: sha(0), target: sha(0), requested: sha(0), compares: 0},
    {name: "sha equals target while source is ahead", source: sha(3), target: sha(1), requested: sha(1), compares: 1},
    {name: "sha behind target when target equals source", source: sha(2), target: sha(2), requested: sha(1), compares: 2},
    {name: "sha behind target while source is even further ahead", source: sha(3), target: sha(2), requested: sha(1), compares: 3},
  ];
  for (const scenario of cases) {
    const github = graphApi({
      parents,
      source: scenario.source,
      target: scenario.target,
      runs: {[sha(1)]: [run(sha(1))], [sha(2)]: [run(sha(2))], [sha(3)]: [run(sha(3))]},
    });
    const result = await selectPromotion(github, {repository, workflowPath, sha: scenario.requested});
    assert.equal(result.state, "current", scenario.name);
    assert.equal(result.sha, undefined, scenario.name);
    assert.equal(github.calls.filter((route) => route.includes("/actions/workflows/")).length, 0, scenario.name);
    assert.equal(github.calls.filter((route) => route.includes("/compare/")).length, scenario.compares, scenario.name);
  }
});

test("explicit sha outside source or incompatible with target is refused before qualification", async () => {
  // Linear base: 0 -> 1 -> 2 -> 3; side branch: 1 -> 4; orphan: 5; merge diamond: 0 -> 1 -> 6 (main) -> 8 (dev) with 0 -> 7 -> 8
  const cases = [
    {
      name: "missing commit (404)",
      parents: chain(1),
      source: sha(1), target: sha(0), requested: sha(99), pattern: /not found|not an ancestor/i,
    },
    {
      name: "orphan commit with no common history",
      parents: {...chain(1), [sha(5)]: []},
      source: sha(1), target: sha(0), requested: sha(5), pattern: /not found|not an ancestor/i,
    },
    {
      name: "commit on diverged branch not in source",
      parents: {...chain(2), [sha(4)]: [sha(1)]},
      source: sha(2), target: sha(0), requested: sha(4), pattern: /not an ancestor/i,
    },
    {
      name: "commit strictly ahead of source",
      parents: chain(2),
      source: sha(1), target: sha(0), requested: sha(2), pattern: /not an ancestor/i,
    },
    {
      name: "target diverged from source when sha equals target",
      parents: {...chain(1), [sha(2)]: [sha(0)]},
      source: sha(1), target: sha(2), requested: sha(2), pattern: /not an ancestor/i,
    },
    {
      name: "target diverged from source when sha is behind target",
      parents: {...chain(1), [sha(2)]: [sha(0)]},
      source: sha(1), target: sha(2), requested: sha(0), pattern: /only moves main forward/i,
    },
    {
      name: "merge-diamond side-branch commit on source lacking target",
      parents: {...chain(1), [sha(6)]: [sha(1)], [sha(7)]: [sha(0)], [sha(8)]: [sha(6), sha(7)]},
      source: sha(8), target: sha(6), requested: sha(7), pattern: /only moves main forward/i,
    },
  ];
  for (const scenario of cases) {
    const github = graphApi({
      parents: scenario.parents,
      source: scenario.source,
      target: scenario.target,
      runs: {[scenario.requested]: [run(scenario.requested)]},
    });
    await assert.rejects(
      selectPromotion(github, {repository, workflowPath, sha: scenario.requested}),
      scenario.pattern,
      scenario.name,
    );
    assert.equal(github.calls.filter((route) => route.includes("/actions/workflows/")).length, 0, scenario.name);
  }
});

test("unqualified explicit sha returns unchecked and never falls back to older or newer green commits", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "promotion-exact-unchecked-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  for (const variant of ["missing", "pending", "failed", "required-failed"]) {
    const primaryRuns = variant === "missing" ? []
      : variant === "pending" ? [run(sha(2), {status: "in_progress", conclusion: null})]
      : variant === "failed" ? [run(sha(2), {conclusion: "failure"})]
      : [run(sha(2))];
    const extraRuns = variant === "required-failed"
      ? {"portable.yml": {[sha(2)]: [run(sha(2), {path: ".github/workflows/portable.yml", conclusion: "failure"})]}}
      : {};
    const github = graphApi({
      parents: chain(3),
      source: sha(3),
      target: sha(0),
      runs: {[sha(1)]: [run(sha(1))], [sha(2)]: primaryRuns, [sha(3)]: [run(sha(3))]},
      extraRuns,
    });
    const url = await serveGraph(t, github);
    const output = path.join(dir, `out-${variant}`);
    const result = await promote({
      "INPUT_GITHUB-TOKEN": "fixture",
      INPUT_SHA: sha(2),
      ...(variant === "required-failed" ? {"INPUT_REQUIRED-WORKFLOWS": "portable.yml"} : {}),
      GITHUB_API_URL: url,
      GITHUB_REPOSITORY: repository,
      GITHUB_OUTPUT: output,
    });
    assert.equal(result.state, "unchecked", variant);
    assert.equal(result.sha, undefined, variant);
    assert.equal(result.skipped.length, 1, variant);
    assert.equal(result.skipped[0].sha, sha(2), variant);
    assert.equal(readFileSync(output, "utf8"), "state=unchecked\nsha=\n", variant);
  }
});

test("actions/promote with explicit sha enforces metadata, prerelease and recheck while preserving sha when source advances", async (t) => {
  const targetCommit = sha(2);
  const newerCommit = sha(3);
  const dir = mkdtempSync(path.join(tmpdir(), "promotion-exact-gates-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const archive = path.join(dir, "build.zip");
  const metadata = {schema_version: 1, source_commit: targetCommit, version: "2.1.0"};
  execFileSync("python3", [
    "-I", "-c",
    "import sys,stat,zipfile; z=zipfile.ZipFile(sys.argv[1],'w'); i=zipfile.ZipInfo('linux.json'); i.external_attr=(stat.S_IFREG|0o644)<<16; z.writestr(i,sys.argv[2]); z.close()",
    archive, JSON.stringify(metadata),
  ]);
  const bytes = readFileSync(archive);
  const digest = createHash("sha256").update(bytes).digest("hex");

  for (const mode of ["source-advances", "target-moves", "target-exact", "target-descendant", "check-replaced", "recovered", "recovered-replaced",
    "recovered-visible", "recovered-visible-replaced", "recovered-visible-job-failed"]) {
    const primary = run(targetCommit);
    const secondary = run(targetCommit, {path: ".github/workflows/portable.yml"});
    let secondaryCalls = 0;
    let artifactFetched = false;
    let postTransferJobReads = 0;
    const github = graphApi({
      parents: chain(3),
      source: targetCommit,
      target: sha(0),
      runs: {[targetCommit]: mode.startsWith("recovered") ? [] : [primary], [newerCommit]: [run(newerCommit)]},
      extraRuns: {"portable.yml": {[targetCommit]: [secondary], [newerCommit]: [run(newerCommit, {path: ".github/workflows/portable.yml"})]}},
    });
    const prereleaseRefs = [];
    const url = await serveGraph(t, github, async (request, response) => {
      assert.equal(request.method, "GET");
      if (mode.startsWith("recovered")) {
        const route = new URL(request.url, "https://api.invalid");
        if (route.pathname.endsWith("/workflows/ci.yml/runs")) {
          if (!route.searchParams.has("head_sha")) {
            const latest = mode.endsWith("-replaced") && artifactFetched
              ? {...primary, run_attempt: 2, conclusion: "failure"} : primary;
            response.end(JSON.stringify(runList([latest])));
            return true;
          }
          if (artifactFetched && mode.startsWith("recovered-visible")) {
            response.end(JSON.stringify(runList([primary])));
            return true;
          }
        }
        if (route.pathname.endsWith(`/runs/${primary.id}/attempts/1/jobs`)) {
          if (artifactFetched) postTransferJobReads++;
          const conclusion = artifactFetched && mode.endsWith("-job-failed") ? "failure" : "success";
          response.end(JSON.stringify({total_count: 1, jobs: [{id: 102, name: "check / full check",
            head_sha: targetCommit, run_id: primary.id, run_attempt: 1, status: "completed", conclusion}]}));
          return true;
        }
        if (route.pathname.endsWith(`/runs/${primary.id}`)) {
          response.end(JSON.stringify(primary));
          return true;
        }
      }
      if (request.url.startsWith(`/repos/${repository}/actions/runs/${primary.id}/artifacts?`)) {
        response.end(JSON.stringify({
          total_count: 1,
          artifacts: [{
            id: 9,
            name: "build",
            size_in_bytes: bytes.length,
            digest: `sha256:${digest}`,
            expired: false,
            created_at: started,
            expires_at: new Date(Date.now() + 600000).toISOString(),
            workflow_run: {id: primary.id, head_sha: targetCommit, head_branch: "dev"},
          }],
        }));
        return true;
      }
      if (request.url === `/repos/${repository}/actions/artifacts/9/zip`) {
        artifactFetched = true;
        if (mode === "source-advances") github.state.source = newerCommit;
        if (mode === "target-moves") github.state.target = sha(1);
        if (mode === "target-exact") github.state.target = targetCommit;
        if (["target-descendant", "check-replaced"].includes(mode)) github.state.target = newerCommit;
        response.end(bytes);
        return true;
      }
      if (request.url.startsWith(`/repos/${repository}/contents/.github/prerelease?ref=`)) {
        prereleaseRefs.push(new URL(request.url, "https://api.invalid").searchParams.get("ref"));
        const buf = Buffer.from("2.1.0-rc\n");
        response.end(JSON.stringify({
          type: "file", path: ".github/prerelease", encoding: "base64",
          size: buf.length, content: buf.toString("base64"),
        }));
        return true;
      }
      if (request.url === `/repos/${repository}/git/matching-refs/tags/v`) {
        response.end(JSON.stringify([]));
        return true;
      }
      if (request.url.includes("/workflows/portable.yml/")) {
        secondaryCalls++;
        if (mode === "check-replaced" && artifactFetched) {
          response.end(JSON.stringify({
            total_count: 2,
            workflow_runs: [secondary, {...secondary, run_attempt: 2, conclusion: "failure"}],
          }));
          return true;
        }
      }
      return false;
    });

    const out = path.join(dir, `out-${mode}`);
    const env = {
      "INPUT_GITHUB-TOKEN": "fixture",
      INPUT_SHA: targetCommit,
      "INPUT_REQUIRED-WORKFLOWS": "portable.yml",
      INPUT_ARTIFACTS: "build",
      "INPUT_RELEASE-METADATA": "linux.json",
      "INPUT_PRERELEASE-FILE": ".github/prerelease",
      RUNNER_TEMP: dir,
      GITHUB_API_URL: url,
      GITHUB_REPOSITORY: repository,
      GITHUB_OUTPUT: out,
    };
    await assertPromoteBoundary(mode, env, out, targetCommit, (result) => {
      assert.equal(result.version, "2.1.0-rc.1");
      assert.deepEqual(prereleaseRefs, [targetCommit]);
      assert.ok(secondaryCalls >= 3, "select, qualify and recheck all inspect required workflow");
    });
    assert.equal(artifactFetched, true, mode);
    if (mode === "recovered-visible") assert.ok(postTransferJobReads >= 2);
  }
});

test("actions/promote with explicit sha rechecks single-workflow runs and rejects malformed INPUT_SHA", async (t) => {
  const targetCommit = sha(2);
  const newerCommit = sha(3);
  const dir = mkdtempSync(path.join(tmpdir(), "promotion-exact-single-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));

  for (const mode of ["source-advances", "target-moves", "check-replaced", "whitespace-sha"]) {
    const primary = run(targetCommit);
    let primaryReads = 0;
    const github = graphApi({
      parents: chain(3),
      source: targetCommit,
      target: sha(0),
      runs: {[targetCommit]: [primary], [newerCommit]: [run(newerCommit)]},
    });
    const url = await serveGraph(t, github, async (request, response) => {
      if (request.url.includes("/workflows/ci.yml/")) {
        primaryReads++;
        if (primaryReads === 2 && mode === "source-advances") github.state.source = newerCommit;
        if (primaryReads === 2 && mode === "target-moves") github.state.target = sha(1);
        if (primaryReads >= 3 && mode === "check-replaced") {
          response.end(JSON.stringify({
            total_count: 2,
            workflow_runs: [primary, {...primary, run_attempt: 2, conclusion: "failure"}],
          }));
          return true;
        }
      }
      return false;
    });
    const out = path.join(dir, `single-${mode}`);
    const env = {
      "INPUT_GITHUB-TOKEN": "fixture",
      INPUT_SHA: mode === "whitespace-sha" ? "   " : targetCommit,
      GITHUB_API_URL: url,
      GITHUB_REPOSITORY: repository,
      GITHUB_OUTPUT: out,
    };
    if (mode === "whitespace-sha") {
      await assert.rejects(promote(env), /40-character|hexadecimal|SHA/i);
      assert.equal(existsSync(out), false);
      assert.equal(github.calls.length, 0);
    } else {
      await assertPromoteBoundary(mode, env, out, targetCommit, () => {
        assert.equal(primaryReads, 3, "select, qualify and recheck all run for explicit sha");
      });
    }
  }
});

for (const [mode, currentTarget] of [
  ["target-exact", sha(2)],
  ["target-descendant", sha(4)],
  ["target-diverged", sha(5)],
  ["check-replaced", sha(4)],
]) {
  test(`promotion recheck with ${mode}`, async (t) => {
    const candidate = sha(2);
    const receipt = run(candidate);
    const github = graphApi({
      parents: {...chain(4), [sha(5)]: [sha(0)]},
      source: candidate, target: sha(0), runs: {[candidate]: [receipt]},
    });
    let reads = 0;
    const url = await serveGraph(t, github, (request, response) => {
      if (!request.url.includes("/workflows/ci.yml/")) return false;
      if (++reads === 2) github.state.target = currentTarget;
      if (reads >= 3 && mode === "check-replaced") {
        response.end(JSON.stringify(runList([{...receipt, run_attempt: 2, conclusion: "failure"}])));
        return true;
      }
      return false;
    });
    const dir = mkdtempSync(path.join(tmpdir(), "promotion-ancestry-"));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const output = path.join(dir, "output");
    await assertPromoteBoundary(mode, {
      "INPUT_GITHUB-TOKEN": "fixture", INPUT_SHA: candidate,
      GITHUB_API_URL: url, GITHUB_REPOSITORY: repository, GITHUB_OUTPUT: output,
    }, output, candidate, () => assert.equal(reads, 3));
    assert.equal(reads, 3, "all qualification reads occurred");
    if (mode.startsWith("target-")) {
      const compared = github.calls.includes(`/repos/${repository}/compare/${candidate}...${currentTarget}?per_page=1`);
      assert.equal(compared, currentTarget !== candidate);
    }
  });
}

test("the promotion writer reconciles an already included candidate and only non-fast-forward refusals", linuxWriter, (t) => {
  const {directory, source, env, sourceGit} = localWriterRepository(t, "promotion-writer-race-");
  const commit = (name) => { sourceGit("commit", "-q", "--allow-empty", "-m", name); return sourceGit("rev-parse", "HEAD"); };
  const base = commit("Base");
  sourceGit("switch", "-q", "-c", "dev");
  const candidate = commit("Candidate"), descendant = commit("Descendant");
  sourceGit("switch", "-q", "-c", "other", base);
  const divergent = commit("Divergent");
  const realGit = execFileSync("sh", ["-c", "command -v git"], {env, encoding: "utf8"}).trim();
  const output = path.join(directory, "output"), trace = path.join(directory, "trace");
  writeFileSync(path.join(directory, "git"), `#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = remote ] && [ "$2" = add ]; then
  exec "$REAL_GIT" remote add origin "$FIXTURE_ORIGIN"
fi
if [ "$1" = push ]; then
  printf 'push\\n' >> "$TRACE"
  if [ -n "$RACE" ]; then
    "$REAL_GIT" -C "$SOURCE" update-ref refs/heads/main "$RACE"
  fi
  if [ "$FAIL" = true ]; then
    printf '!\\t%s:refs/heads/main\\t[remote rejected] (hook declined)\\n' "$SHA"
    exit 1
  fi
fi
exec "$REAL_GIT" "$@"
`, {mode: 0o700});

  for (const [initial, race, fail, success, attempted] of [
    [candidate, "", false, true, false],
    [descendant, "", false, true, false],
    [base, candidate, false, true, true],
    [base, descendant, false, true, true],
    [base, divergent, false, false, true],
    [base, descendant, true, false, true],
  ]) {
    sourceGit("update-ref", "refs/heads/main", initial);
    writeFileSync(output, "");
    writeFileSync(trace, "");
    const result = spawnSync("bash", [writer], {
      cwd: directory, encoding: "utf8", timeout: 30000,
      env: {...env, PATH: `${directory}:${env.PATH}`, REAL_GIT: realGit, SOURCE: source,
        FIXTURE_ORIGIN: pathToFileURL(source).href, RACE: race, FAIL: String(fail), TRACE: trace,
        OPERATION: "promote", SHA: candidate, TARGET: "main", REPOSITORY: repository,
        RUNNER_TEMP: directory, KEY: "fixture\n-----END OPENSSH PRIVATE KEY-----", GITHUB_OUTPUT: output},
    });
    assert.equal(result.status, success ? 0 : 1, result.stdout + result.stderr);
    assert.equal(sourceGit("rev-parse", "main"), race || initial);
    assert.equal(readFileSync(trace, "utf8"), attempted ? "push\n" : "", "no repeated push");
    assert.equal(readFileSync(output, "utf8"), success ? "state=current\n" : "failure-reason=protected-git-failed\n", result.stdout + result.stderr);
  }
});
