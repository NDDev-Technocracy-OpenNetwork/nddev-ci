import { readFileSync, writeFileSync } from "node:fs";
import { entryLabels, hostedLabels, profileHostedLabels } from "../lib/runner-profile.mjs";

const work = "inputs.runner-profile";
const helper = "(inputs['runner-light-profile'] || inputs['runner-profile'] || '')";
const workRunner = "(inputs.runner || vars.NDDEV_CI_RUNNER)";
const partRunner = "(fromJSON(inputs['part-runners'])[matrix.part.group] || inputs.runner || vars.NDDEV_CI_RUNNER)";
const lightRunner = "(inputs['runner-light'] || vars.NDDEV_CI_RUNNER_LIGHT || inputs.runner)";
// recipe.yml's runner is often native, so its light job falls back to the work lane's variable.
const recipeLightRunner = "(inputs['runner-light'] || vars.NDDEV_CI_RUNNER_LIGHT || vars.NDDEV_CI_RUNNER)";
const registryRunner = "(inputs['runner-registry'] || vars.NDDEV_CI_RUNNER_REGISTRY)";
const releaseRunner = "(inputs['runner-release'] || vars.NDDEV_CI_RUNNER_RELEASE)";

const defaultImage = "'" + profileHostedLabels["linux-x64"] + "'";
const privateRepo = "github.event.repository.private";
const dispatch = "github.event_name == 'workflow_dispatch' && github.event.inputs.runner == 'github'";
const dispatchProfile = "github.event.inputs['runner-profile']";
const labels = "github.event.pull_request.labels.*.name";
const manual = "(contains(" + labels + ", 'runner:github') || (" + dispatch + " && " + dispatchProfile + " == ''))";
const image = (profile) => "fromJSON('" + JSON.stringify(profileHostedLabels) + "')[" + profile + "]";

const botPullRequest = [
  "github.event_name == 'pull_request'",
  "github.event.sender.type == 'Bot'",
  "github.event.pull_request.user.type == 'Bot'",
  "github.actor == github.triggering_actor",
  "!startsWith(github.head_ref, 'release/')",
].join(" && ");
function maintenanceRunner(managed) {
  const listed = "contains(fromJSON(inputs['runner-maintenance'] || vars.NDDEV_CI_RUNNER_MAINTENANCE || '[]'), " + managed + ")";
  return "(" + botPullRequest + " && " + listed + " && format('{0}-maintenance', " + managed + ") || " + managed + ")";
}

function route(file, {
  profile = work, managed = workRunner, recipe = false, maintenance = false, managedOnly = false,
  fixedHosted = false, manualHosted = false, publicOnly = false, registry = false, lightLinux = false,
} = {}) {
  const managedLane = maintenance ? maintenanceRunner(managed) : managed;
  // A light job beside a native one: Linux whenever the run is hosted, whatever the recipe's platform.
  if (lightLinux) {
    const hosted = "(inputs.mode == 'public-hosted' || inputs.mode == 'auto' && (!" + privateRepo + " || " + manual + "))";
    return "      ${{ " + hosted + " && " + defaultImage + " || " + managedLane + " }}";
  }
  if (managedOnly) return ["$" + "{{", managedLane, "}}"].map((line) => "      " + line).join("\n");
  if (registry) return "      ${{ " + privateRepo + " && " + managedLane + " || " + defaultImage + " }}";
  if (fixedHosted) {
    const hosted = manualHosted ? "(!" + privateRepo + " || contains(" + labels + ", 'runner:github') || " + dispatch + ")" : "!" + privateRepo;
    return "      ${{ " + hosted + " && " + defaultImage + " || " + managedLane + " }}";
  }
  const matchesLabel = "contains(" + labels + ", format('runner:github:{0}', " + profile + "))";
  const matchesDispatch = "(" + dispatch + " && " + dispatchProfile + " == " + profile + ")";
  const scoped = "(" + profile + " != '' && (" + matchesLabel + " || " + matchesDispatch + "))";
  const labelsForPublic = JSON.stringify(hostedLabels[entryLabels[file]]);
  const configured = "contains(fromJSON('" + labelsForPublic + "'), inputs.hosted-runner) && inputs.hosted-runner";
  const publicImage = recipe
    ? "(inputs.hosted-runner == '' && (" + image(profile) + " || " + defaultImage + ") || " + configured + ")"
    : "(" + configured + " || " + defaultImage + ")";
  if (publicOnly) return "      ${{ !" + privateRepo + " && " + publicImage + " || " + privateRepo + " && " + managedLane + " }}";
  // Keep an invalid explicit hosted label from sending a public or manually hosted recipe to
  // a managed runner.
  const managedRoute = recipe ? "!" + manual + " && " + managedLane : managedLane;
  const legacyImage = recipe ? publicImage : defaultImage;
  if (["check.yml", "recipe.yml", "merge-stops.yml"].includes(file)) {
    return [
      "$" + "{{ (inputs.mode == 'public-hosted' || inputs.mode == 'auto' && !" + privateRepo + ") && " + publicImage,
      "|| " + privateRepo + " && (inputs.mode == 'auto' && (" + scoped + " && " + image(profile) +
        " || " + manual + " && (" + image(profile) + " || " + legacyImage + "))",
      "|| (inputs.mode == 'contour' && " + managedLane + " || inputs.mode == 'auto' && " + managedRoute + ")) || '' }}",
    ].map((line) => "      " + line).join("\n");
  }
  return [
    "$" + "{{ !" + privateRepo + " && " + publicImage + " || " + privateRepo + " && (" +
      scoped + " && " + image(profile) + " || " + manual + " && (" + image(profile) + " || " + legacyImage + ")",
    "|| " + managedRoute + ") || '' }}",
  ].map((line) => "      " + line).join("\n");
}

const paths = {
  "check.yml": {
    plan: { profile: helper, managed: lightRunner, maintenance: true },
    registry: { managed: registryRunner, maintenance: true, managedOnly: true },
    check: { managed: partRunner, maintenance: true },
    join: { profile: helper, managed: lightRunner, maintenance: true },
  },
  "merge-stops.yml": { stops: { profile: helper, managed: lightRunner, maintenance: true } },
  "nextest-shards.yml": {
    archive: { maintenance: true },
    shard: { maintenance: true },
  },
  "recipe.yml": {
    plan: { managed: recipeLightRunner, maintenance: true, lightLinux: true },
    recipe: { recipe: true, maintenance: true },
  },
  "image.yml": { image: { maintenance: true, publicOnly: true } },
  "image-index.yml": { index: { fixedHosted: true } },
  "image-tag.yml": { tag: { managed: releaseRunner, fixedHosted: true } },
  "promote.yml": { promote: { managed: releaseRunner, publicOnly: true } },
  "release.yml": { release: { managed: releaseRunner, fixedHosted: true } },
  "merge-on-green.yml": { merge: { managed: releaseRunner, fixedHosted: true } },
  "security.yml": { security: { managed: lightRunner, maintenance: true, publicOnly: true } },
  "source-version.yml": { ready: { maintenance: true, fixedHosted: true, manualHosted: true } },
  "select-registry-input.yml": { select: { managed: registryRunner, registry: true } },
};
const marked = /(^    # runner-profile:(\S+)\n)    runs-on:[^\n]*(?:\n      [^\n]+)*/gm;

const mode = process.argv[2];
if (!["--check", "--write"].includes(mode) || process.argv.length !== 3)
  throw new Error("usage: node tools/runner-profiles.mjs --check|--write");

for (const [file, jobs] of Object.entries(paths)) {
  const url = new URL("../.github/workflows/" + file, import.meta.url);
  const before = readFileSync(url, "utf8");
  const found = new Set();
  const after = before.replace(marked, (_, marker, job) => {
    if (!Object.hasOwn(jobs, job) || found.has(job)) throw new Error("Unexpected runner profile marker: " + file + " " + job);
    found.add(job);
    return marker + "    runs-on: >-\n" + route(file, jobs[job]);
  });
  if (found.size !== Object.keys(jobs).length) throw new Error("Missing runner profile marker: " + file);
  if (before === after) continue;
  if (mode === "--check") throw new Error("Runner profiles differ in " + file + ". Run just fix.");
  writeFileSync(url, after);
}
