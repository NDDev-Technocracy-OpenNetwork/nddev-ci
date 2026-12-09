import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cleanup, exactSources, stage } from "../actions/exact-inputs/run.mjs";

const first = "Example/primary";
const second = "Example/secondary";
const pins = (sha = "a".repeat(40), other = "b".repeat(40)) => [
  { repository: first, commit: sha, history: true },
  { repository: second, commit: other },
];
const manifest = (sources) => 'schema-version = 1\n' + sources.map(({ repository, commit }, i) =>
  '\n[inputs.source-' + i + ']\nrepository = "' + repository + '"\ncommit = "' + commit + '"\n').join("");
const key = (repository, material) =>
  [repository, "-----BEGIN OPENSSH PRIVATE KEY-----", material, "-----END OPENSSH PRIVATE KEY-----", ""].join("\n");
const keys = key(first, "Rml4dHVyZTE=") + key(second, "Rml4dHVyZTI=");

test("only the exact approved Git sources and isolated keys are admitted", () => {
  const sources = pins();
  const policy = JSON.stringify(sources);
  assert.deepEqual(exactSources(manifest([...sources].reverse()), policy, keys).map((source) => source.directory),
    ["primary", "secondary"]);
  const changed = [
    [],
    sources.slice(0, 1),
    [sources[0], sources[0]],
    [sources[0], { ...sources[1], repository: "Another/secondary" }],
    [sources[0], { ...sources[1], repository: "Example/Secondary" }],
    pins(sources[0].commit, "c".repeat(40)),
    pins(sources[0].commit, "HEAD"),
  ];
  for (const candidate of changed)
    assert.throws(() => exactSources(manifest(candidate), policy, keys), /schema-1|approved source set|approved repository/);
  for (const bundle of [key(first, "Rml4dHVyZTE="), keys + key("Example/extra", "ZXh0cmE="),
    key(first, "Rml4dHVyZTE=") + key(second, "Rml4dH\nVyZTE="),
    keys.replace(second, "Another/secondary")])
    assert.throws(() => exactSources(manifest(sources), policy, bundle), /deploy key|deploy-key|approved repository/);
  assert.throws(() => exactSources(manifest(sources), "[", keys), /malformed/);
  const colliding = [sources[0], { ...sources[1], repository: "Another/PRIMARY" }];
  assert.throws(() => exactSources(manifest(colliding), JSON.stringify(colliding),
    key(first, "Rml4dHVyZTE=") + key("Another/PRIMARY", "Rml4dHVyZTI=")), /distinct/);
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd, text) {
  writeFileSync(join(cwd, "data.txt"), text);
  git(cwd, "add", ".");
  git(cwd, "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
    "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture");
  return git(cwd, "rev-parse", "HEAD");
}

test("the Git acquisition stages full and shallow objects, scrubs keys, and cleans partial failures", {
  skip: process.platform !== "linux",
}, () => {
  const temp = mkdtempSync(join(tmpdir(), "exact source fixture "));
  try {
    const source = join(temp, "source");
    const project = join(temp, "project");
    const bin = join(temp, "bin");
    for (const repo of [source, project]) {
      mkdirSync(repo);
      git(repo, "init", "-q");
    }
    const parent = commit(source, "parent");
    const tip = commit(source, "tip");
    git(source, "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
      "-c", "tag.gpgSign=false", "tag", "-am", "Fixture", "tagged");
    const tag = git(source, "rev-parse", "tagged");
    const policy = pins(tip, tip);
    const input = join(project, "inputs.toml");
    writeFileSync(input, manifest(policy));
    const sha = commit(project, "project");
    writeFileSync(input, "uncommitted data is ignored");
    mkdirSync(bin);
    const trace = join(temp, "ssh-trace");
    const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
    const shim = (secondAllowed = true) => writeFileSync(join(bin, "ssh"), [
      "#!/bin/sh",
      "set -eu",
      "keyfile=''",
      "for arg do",
      '  case "$arg" in',
      "    -G) exit 0 ;;",
      '    */credentials/key) keyfile="$arg" ;;',
      '    git-upload-pack*) command="$arg" ;;',
      "  esac",
      "done",
      'test -f "$keyfile"',
      'test "$(stat -c %a "$keyfile")" = 600',
      'if env | grep -q "^INPUT_READ-KEYS="; then exit 3; fi',
      'case "$command" in',
      '  "git-upload-pack \'/Example/primary.git\'") grep -qx Rml4dHVyZTE= "$keyfile" ;;',
      '  "git-upload-pack \'/Example/secondary.git\'") grep -qx Rml4dHVyZTI= "$keyfile"; ' + (secondAllowed ? "true" : "exit 1") + " ;;",
      "  *) exit 2 ;;",
      "esac",
      'printf "%s\\n" "$command" >> ' + quote(trace),
      "exec git upload-pack " + quote(source),
    ].join("\n") + "\n", { mode: 0o700 });
    shim();
    const env = {
      PATH: bin + ":" + process.env.PATH,
      RUNNER_OS: "Linux",
      RUNNER_TEMP: temp,
      GITHUB_WORKSPACE: project,
      GITHUB_SHA: sha,
      GITHUB_STATE: join(temp, "state"),
      GITHUB_OUTPUT: join(temp, "output"),
      INPUT_MANIFEST: "inputs.toml",
      INPUT_SOURCES: JSON.stringify(policy),
      "INPUT_READ-KEYS": keys,
    };

    stage(env);
    const root = readFileSync(env.GITHUB_OUTPUT, "utf8").split("\n")[0].slice("directory=".length);
    assert.deepEqual(readdirSync(root).sort(), ["inputs", "reports"]);
    for (const repo of ["primary", "secondary"])
      assert.equal(git(join(root, "inputs", repo), "rev-parse", "FETCH_HEAD"), tip);
    assert.equal(git(join(root, "inputs", "primary"), "rev-parse", "FETCH_HEAD^"), parent);
    assert.equal(git(join(root, "inputs", "secondary"), "rev-parse", "--is-shallow-repository"), "true");
    assert.equal(readFileSync(trace, "utf8").split("\n").filter(Boolean).length, 2);
    cleanup(root, temp);
    assert.equal(existsSync(root), false);
    assert.throws(() => cleanup(project, temp), /outside/);
    rmSync(env.GITHUB_OUTPUT);

    shim(false);
    assert.throws(() => stage(env), /could not fetch/);
    assert.equal(existsSync(env.GITHUB_OUTPUT), false);
    assert.equal(readdirSync(temp).filter((entry) => entry.startsWith("nddev-ci-exact-")).length, 0);
    assert.throws(() => stage({ ...env, GITHUB_SHA: parent }), /checkout changed/);

    shim();
    const invalid = pins(tag, tip);
    writeFileSync(input, manifest(invalid));
    const tagTest = commit(project, "tag pin");
    assert.throws(() => stage({ ...env, GITHUB_SHA: tagTest, INPUT_SOURCES: JSON.stringify(invalid) }),
      /fetched commit differs/);
    assert.equal(readdirSync(temp).filter((entry) => entry.startsWith("nddev-ci-exact-")).length, 0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("report selection preserves available failure diagnostics and requires all success reports", {
  skip: process.platform !== "linux",
}, () => {
  const declaration = readFileSync(new URL("../.github/workflows/protected-recipe.yml", import.meta.url), "utf8");
  const [, run] = declaration.match(/        id: reports\n.*?        run: \|\n(.*?)\n\n/s);
  const script = run.replace(/^ {10}/gm, "");
  const temp = mkdtempSync(join(tmpdir(), "report fixture "));
  try {
    const reports = join(temp, "reports");
    const report = join(reports, "comparison.json");
    const output = join(temp, "output");
    mkdirSync(reports);
    writeFileSync(report, "{}\n");
    const select = (all, names = "comparison.json\nmatrix.json") => {
      writeFileSync(output, "");
      try {
        execFileSync("bash", ["-c", script], {
          env: { ...process.env, REPORT_FILES: names, REPORT_ROOT: reports, REQUIRE_ALL: all, GITHUB_OUTPUT: output },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        return error.status;
      }
      return readFileSync(output, "utf8");
    };
    assert.equal(select("false"), "paths<<NDDEV_CI_REPORT_PATHS\n" + report + "\nNDDEV_CI_REPORT_PATHS\n");
    assert.equal(select("false", "absent.txt"), "");
    assert.equal(select("true"), 1);
    assert.equal(select("false", "../comparison.json"), 1);
    symlinkSync(report, join(reports, "linked.json"));
    assert.equal(select("false", "linked.json"), 1);
    writeFileSync(join(reports, "matrix.json"), "[]\n");
    assert.match(select("true"), /comparison\.json\n.*matrix\.json/);
    truncateSync(join(reports, "matrix.json"), 16 * 1024 * 1024);
    assert.equal(select("false"), 1);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
