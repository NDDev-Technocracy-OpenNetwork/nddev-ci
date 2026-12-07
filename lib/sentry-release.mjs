import path from "node:path";
import { ActionError } from "./release-asset.mjs";

export const outputNames = [
  "created", "commits", "debug-files", "sourcemaps", "proguard", "dart-symbol-maps-uploaded", "finalized", "deployed",
];

export function sentryInput(environment, name, fallback = "") {
  return (environment[`INPUT_${name.toUpperCase()}`] ?? "").trim() || fallback;
}

export function releaseGate(environment) {
  const input = (name) => sentryInput(environment, name);
  if (input("enabled") === "false") return "Sentry release is disabled.";
  if (["org", "project", "release", "auth-token"].some((name) => !input(name)))
    return "Sentry release configuration is incomplete.";
  return "";
}

// Do not inherit other Sentry settings or expose action inputs to subprocesses.
export function cleanSentryEnvironment(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !/^(?:SENTRY_|INPUT_)/i.test(key)));
}

export function releaseEnvironment(environment) {
  const input = (name) => sentryInput(environment, name);
  const url = input("url");
  return {
    ...cleanSentryEnvironment(environment),
    SENTRY_AUTH_TOKEN: input("auth-token"),
    SENTRY_ORG: input("org"),
    SENTRY_PROJECT: input("project"),
    ...(url ? { SENTRY_URL: url } : {}),
    SENTRY_DISABLE_UPDATE_CHECK: "1",
    SENTRY_LOG_LEVEL: "error",
  };
}

function positional(value) {
  if (!value || /^-|[\r\n\0]/.test(value))
    throw new ActionError("Invalid Sentry command argument.");
  return value;
}

function paths(value) {
  return value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map(positional);
}

function positiveInteger(value) {
  if (!/^[1-9][0-9]*$/.test(value))
    throw new ActionError("Sentry wait and depth must be positive integers.");
  return value;
}

export function releasePlan(environment) {
  if (releaseGate(environment)) return [];
  const input = (name, fallback) => sentryInput(environment, name, fallback);
  const release = positional(input("release"));
  const steps = [];
  const add = (name, args, options = {}) => steps.push({ name, args, ...options });
  if (input("create-release", "true") !== "false")
    add("created", ["releases", "new", release], { fallback: ["releases", "info", release] });
  const commits = ["releases", "set-commits", release];
  switch (input("commit-mode", "auto")) {
    case "commit":
      add("commits", [...commits, "--commit", `${positional(input("commit-repository", environment.GITHUB_REPOSITORY))}@${positional(input("commit-sha", environment.GITHUB_SHA))}`]);
      break;
    case "auto":
      add("commits", [...commits, "--auto", "--ignore-missing"]);
      break;
    case "local":
      add("commits", [...commits, "--local", ...(input("initial-depth") ? ["--initial-depth", positiveInteger(input("initial-depth"))] : [])]);
      break;
    case "none":
      break;
    default:
      throw new ActionError("Unknown Sentry commit-mode.");
  }
  const maps = paths(input("sourcemaps"));
  if (maps.length) {
    const dist = input("sourcemaps-dist", input("dist"));
    const prefix = input("sourcemaps-url-prefix");
    const noRewrite = input("sourcemaps-no-rewrite") === "true";
    add("sourcemaps", ["sourcemaps", "upload", "--release", release,
      ...(dist ? ["--dist", dist] : []), ...(prefix ? ["--url-prefix", prefix] : []),
      ...(noRewrite ? ["--no-rewrite"] : []), "--validate", "--wait", ...maps],
      noRewrite ? {} : { before: ["sourcemaps", "inject", ...maps] });
  }
  const debug = paths(input("debug-files"));
  if (debug.length)
    add("debug-files", ["debug-files", "upload",
      ...(input("include-sources", "true") !== "false" ? ["--include-sources"] : []),
      "--wait-for", positiveInteger(input("wait-for", "600")), ...debug]);
  const proguard = paths(input("proguard"));
  if (proguard.length) {
    if (!path.isAbsolute(environment.RUNNER_TEMP ?? ""))
      throw new ActionError("Sentry Proguard upload requires RUNNER_TEMP.");
    const proguardPath = path.join(environment.RUNNER_TEMP, "proguard-uuids.properties");
    if (/[\r\n\0]/.test(proguardPath)) throw new ActionError("Invalid Proguard properties path.");
    add("proguard", ["upload-proguard", "--require-one", "--write-properties",
      proguardPath, ...proguard], { proguardPath });
  }
  for (const pair of paths(input("dart-symbol-maps"))) {
    const separator = pair.indexOf("=");
    if (separator < 1) throw new ActionError("Dart symbol maps require MAPPING=DEBUG_FILE pairs.");
    add("dart-symbol-maps-uploaded", ["dart-symbol-map", "upload",
      positional(pair.slice(0, separator).trim()), positional(pair.slice(separator + 1).trim())]);
  }
  if (input("finalize", "true") !== "false")
    add("finalized", ["releases", "finalize", release]);
  if (input("deploy") === "true") {
    const name = input("deploy-name"), url = input("deploy-url");
    const deployment = input("environment");
    if (!deployment) throw new ActionError("Sentry deploy requires environment.");
    add("deployed", ["deploys", "new", "-r", release, "-e", deployment,
      ...(name ? ["-n", name] : []), ...(url ? ["-u", url] : [])]);
  }
  return steps;
}

// The runner supplies an argv-only invocation. No command output enters annotations.
export function executeReleasePlan(steps, { invoke, required = true, warn = () => {}, outputs }) {
  let artifactsComplete = true;
  const failedOutputs = new Set();
  for (const step of steps) {
    if (!artifactsComplete && ["finalized", "deployed"].includes(step.name)) continue;
    const succeeded = (!step.before || invoke(step.before)) && invoke(step.args);
    if (!succeeded && step.fallback && invoke(step.fallback)) continue;
    if (succeeded) {
      if (outputNames.includes(step.name) && !failedOutputs.has(step.name)) outputs[step.name] = "true";
      if (step.proguardPath) outputs["proguard-uuids-path"] = step.proguardPath;
      continue;
    }
    if (outputNames.includes(step.name)) {
      outputs[step.name] = "false";
      failedOutputs.add(step.name);
    }
    const message = `Sentry ${step.name} operation failed.`;
    if (required) throw new ActionError(message);
    warn(message);
    if (step.name === "created") break;
    if (step.name !== "commits") artifactsComplete = false;
  }
}
