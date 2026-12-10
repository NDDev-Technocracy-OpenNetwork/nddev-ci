import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { entryLabels, hostedLabels, profileHostedLabels } from "../lib/runner-profile.mjs";

const folder = new URL("../.github/workflows/", import.meta.url);
const read = (name) => readFileSync(new URL(name, folder), "utf8");

// The label arrays inside a workflow's runs-on expressions and its `case` label checks.
function lists(text) {
  const arrays = [...text.matchAll(/fromJSON\('(\[[^\]]*\])'\)/g)].map((match) => JSON.parse(match[1]));
  const cases = [...text.matchAll(/^\s*(?:case "\$HOSTED_RUNNER" in )?((?:[a-z0-9.-]+ \| )+[a-z0-9.-]+)\) ;;/gm)]
    .map((match) => match[1].split(" | "));
  return {arrays, cases};
}

test("every entry point's hosted labels are the module's list", () => {
  for (const [name, kind] of Object.entries(entryLabels)) {
    const {arrays, cases} = lists(read(name));
    assert.ok(arrays.length > 0, `${name} has no label list in runs-on`);
    for (const list of [...arrays, ...cases]) assert.deepEqual(list, hostedLabels[kind], name);
  }
});

test("no other workflow chooses among hosted labels", () => {
  for (const name of readdirSync(folder)) {
    if (Object.hasOwn(entryLabels, name)) continue;
    assert.equal(lists(read(name)).arrays.length, 0, `${name} lists hosted labels; add it to entryLabels`);
  }
});

test("recipe.yml describes exactly the labels it accepts", () => {
  const description = read("recipe.yml").split("      hosted-runner:")[1].split("type:")[0];
  for (const label of hostedLabels.recipe) assert.match(description, new RegExp(`\\b${label.replace(".", "\\.")}\\b`));
});

const startsWith = (value, prefix) =>
  String(value ?? "").toLowerCase().startsWith(String(prefix).toLowerCase());

function githubContext({
  labels = [], target = "", provider = "github", event = "pull_request", headRef = "",
  privateRepo = true, actor = "developer", triggeringActor = actor, sender = "User", author = "User",
} = {}) {
  return {
    actor, triggering_actor: triggeringActor, event_name: event,
    head_ref: event === "pull_request" ? headRef : "",
    event: {
      repository: { private: privateRepo }, sender: { type: sender },
      pull_request: { labels: event === "pull_request" ? labels : [], user: { type: author } },
      inputs: { runner: provider, "runner-profile": target },
    },
  };
}

const runnerVars = {
  NDDEV_CI_RUNNER: "managed-linux",
  NDDEV_CI_RUNNER_LIGHT: "managed-light",
  NDDEV_CI_RUNNER_REGISTRY: "managed-small",
  NDDEV_CI_RUNNER_RELEASE: "managed-release",
  NDDEV_CI_RUNNER_MAINTENANCE: JSON.stringify([
    "managed-bounded", "managed-light", "managed-small", "managed-linux", "managed-mac", "managed-windows",
  ]),
};

function route(file, job) {
  const block = read(file).split("# runner-profile:" + job + "\n    runs-on: >-\n")[1].split(/\n    \S/)[0];
  const expression = block.trim().slice(3, -2)
    .replaceAll("github.event.pull_request.labels.*.name", "github.event.pull_request.labels")
    .replaceAll("inputs.runner-profile", "inputs['runner-profile']")
    .replaceAll("inputs.hosted-runner", "inputs['hosted-runner']");
  // The emitted expressions use only these four actions primitives and boolean selection.
  const evaluate = new Function("github", "inputs", "vars", "matrix", "contains", "format", "fromJSON", "startsWith", "return (" + expression + ")");
  return (options = {}) => {
    const { profile = "", runner = "managed-example", hosted = "", group = "", partRunners = {}, mode = "auto",
      light = "", lightProfile = "", release = "", registry = "", maintenance = "", vars = {} } = options;
    return evaluate(githubContext(options),
      { runner, mode, "runner-profile": profile, "hosted-runner": hosted, "part-runners": JSON.stringify(partRunners),
        "runner-light": light, "runner-light-profile": lightProfile, "runner-release": release,
        "runner-registry": registry, "runner-maintenance": maintenance },
      { ...runnerVars, ...vars },
      { part: { group } },
      (values, value) => values.includes(value), (form, value) => form.replace("{0}", value), JSON.parse, startsWith);
  };
}

test("Linux hosted defaults and explicit compatibility labels stay available", () => {
  assert.equal(profileHostedLabels["linux-x64"], "ubuntu-26.04");
  assert.equal(profileHostedLabels["linux-arm64"], "ubuntu-26.04-arm");
  for (const [file, job] of [
    ["check.yml", "plan"], ["check.yml", "check"], ["check.yml", "join"],
    ["merge-stops.yml", "stops"], ["nextest-shards.yml", "archive"], ["nextest-shards.yml", "shard"],
    ["image.yml", "image"], ["recipe.yml", "recipe"], ["promote.yml", "promote"], ["security.yml", "security"],
  ]) {
    const select = route(file, job);
    assert.equal(select({ privateRepo: false }), "ubuntu-26.04", file + " " + job);
    for (const hosted of ["ubuntu-24.04", "ubuntu-24.04-arm", "ubuntu-26.04", "ubuntu-26.04-arm"]) {
      assert.equal(select({ privateRepo: false, hosted }), hosted, file + " " + job);
    }
    if (file !== "recipe.yml") {
      assert.match(read(file), /      hosted-runner:\n(?:        [^\n]+\n)*?        default: ubuntu-26\.04\n/);
    }
  }
  const recipe = route("recipe.yml", "recipe");
  assert.equal(recipe({ privateRepo: false, profile: "linux-arm64" }), "ubuntu-26.04-arm");
});

test("recipe.yml plans a pull request's native leg on a light Linux job", () => {
  const plan = route("recipe.yml", "plan");
  for (const hosted of ["", "macos-26", "windows-2025", "ubuntu-26.04-arm"]) {
    assert.equal(plan({ privateRepo: false, hosted, profile: "macos-arm64" }), "ubuntu-26.04", hosted);
  }
  assert.equal(plan({ runner: "managed-mac", profile: "macos-arm64" }), "managed-light");
  assert.equal(plan({ runner: "managed-mac", vars: { NDDEV_CI_RUNNER_LIGHT: "" } }), "managed-linux");
  assert.equal(plan({ runner: "managed-mac", light: "managed-bounded" }), "managed-bounded");
  assert.equal(plan({ runner: "managed-mac", labels: ["runner:github"] }), "ubuntu-26.04");
  assert.equal(plan({ runner: "managed-mac", mode: "public-hosted" }), "ubuntu-26.04");
  assert.equal(plan({ runner: "managed-mac", sender: "Bot", author: "Bot" }), "managed-light-maintenance");
});

test("a scoped restart moves just the matching work to the same platform", () => {
  const check = route("check.yml", "check");
  const recipe = route("recipe.yml", "recipe");
  for (const [target, image] of Object.entries(profileHostedLabels)) {
    for (const event of ["pull_request", "workflow_dispatch"]) {
      for (const profile of Object.keys(profileHostedLabels)) {
        const args = { labels: ["runner:github:" + target], target, event, profile };
        for (const select of [check, recipe])
          assert.equal(select(args), profile === target ? image : "managed-example", event + " " + profile + " " + target);
      }
    }
  }
  for (const select of [check, recipe]) {
    assert.equal(select({labels:["runner:github:mismatched"], profile:"mismatched"}), "managed-example");
    assert.equal(select({labels:["runner:github:macos-arm64"]}), "managed-example");
    assert.equal(select({event:"workflow_dispatch", provider:"ours", target:"macos-arm64", profile:"macos-arm64"}), "managed-example");
    assert.equal(select({event:"workflow_dispatch", target:"mismatched", profile:"mismatched"}), "managed-example");
    const labels = ["runner:github:macos-arm64", "runner:github:windows-x64"];
    assert.equal(select({labels, profile:"windows-x64"}), profileHostedLabels["windows-x64"]);
    assert.equal(select({labels, profile:"linux-x64"}), "managed-example");
  }
});

test("light jobs follow the cross-architecture Linux light class", () => {
  for (const [file, job] of [["check.yml", "plan"], ["check.yml", "join"], ["merge-stops.yml", "stops"]]) {
    const select = route(file, job);
    const mac = {runner:"managed-mac", profile:"macos-arm64", lightProfile:"linux-arm64"};
    assert.equal(select({...mac, labels:["runner:github:macos-arm64"]}), "managed-light");
    assert.equal(select({...mac, labels:["runner:github:linux-arm64"]}), profileHostedLabels["linux-arm64"]);
    const windows = {runner:"example-windows", profile:"windows-x64", lightProfile:"linux-x64"};
    assert.equal(select({...windows, target:"windows-x64", event:"workflow_dispatch"}), "managed-light");
    assert.equal(select({...windows, target:"linux-x64", event:"workflow_dispatch"}), profileHostedLabels["linux-x64"]);
    assert.equal(select({runner:"managed-linux", profile:"linux-x64"}), "managed-light");
    assert.equal(select({runner:"managed-small", profile:"linux-x64"}), "managed-light");
    assert.equal(select({runner:"managed-light"}), "managed-light");
    assert.equal(select({runner:"managed-light", lightProfile:"linux-x64", labels:["runner:github:linux-x64"]}), profileHostedLabels["linux-x64"]);
  }
});

test("a private check can opt in to per-part runner labels", () => {
  const select = route("check.yml", "check");
  const partRunners = { check: "managed-light", test: "managed-linux" };
  const args = { event: "push", partRunners, profile: "linux-x64" };
  assert.equal(select({ ...args, group: "check" }), "managed-light");
  assert.equal(select({ ...args, group: "test" }), "managed-linux");
  assert.equal(select({ ...args, group: "build" }), "managed-example");
  assert.equal(select({ ...args, group: "short", event: "pull_request" }), "managed-example");
  assert.equal(select({ ...args, group: "short", event: "pull_request", partRunners: { short: "managed-light" } }),
    "managed-light");
  assert.equal(select({ ...args, group: "short", event: "pull_request", partRunners: { short: "managed-light" },
    actor: "renovate[bot]", author: "Bot", sender: "Bot" }), "managed-light-maintenance");
  assert.equal(select({ ...args, group: "check", privateRepo: false }), profileHostedLabels["linux-x64"]);
  assert.equal(select({ ...args, group: "check", event: "workflow_dispatch", target: "linux-x64" }),
    profileHostedLabels["linux-x64"]);
});

test("public and unqualified manual selection preserve their routes", () => {
  const recipe = route("recipe.yml", "recipe");
  assert.equal(recipe({privateRepo:false, profile:"macos-arm64"}), profileHostedLabels["macos-arm64"]);
  assert.equal(recipe({privateRepo:false, hosted:"macos-26", profile:"macos-arm64"}), "macos-26");
  assert.equal(recipe({privateRepo:false, hosted:"managed-example", labels:["runner:github:macos-arm64"], profile:"macos-arm64"}), "");
  for (const args of [{labels:["runner:github"]}, {event:"workflow_dispatch"}]) {
    assert.equal(recipe({...args, profile:"windows-x64"}), profileHostedLabels["windows-x64"]);
    assert.equal(recipe({...args, hosted:"macos-26"}), "macos-26");
    assert.equal(recipe({...args, hosted:"managed-example"}), "");
  }
});

test("recipes accept standard hosted Intel macOS images", () => {
  const recipe = route("recipe.yml", "recipe");
  for (const hosted of ["macos-15-intel", "macos-26-intel"]) {
    assert.equal(recipe({ privateRepo: false, hosted }), hosted);
    assert.equal(recipe({ labels: ["runner:github"], hosted }), hosted);
    assert.equal(recipe({ hosted }), "managed-example");
  }
  assert.equal(recipe({ privateRepo: false, hosted: "macos-26-large" }), "");
  assert.equal(recipe({ labels: ["runner:github"], hosted: "macos-26-large" }), "");
});

test("explicit modes select the stated runner and auto honors an approved fallback", () => {
  for (const select of [route("check.yml", "check"), route("recipe.yml", "recipe"), route("merge-stops.yml", "stops")]) {
    assert.equal(select({mode: "public-hosted", hosted: "ubuntu-26.04"}), "ubuntu-26.04");
    assert.equal(select({mode: "contour", labels: ["runner:github"], light: "managed-example"}), "managed-example");
    assert.equal(select({mode: "auto", labels: ["runner:github"]}), "ubuntu-26.04");
    assert.equal(select({mode: "contour", privateRepo: false}), "");
    assert.equal(select({mode: "invalid"}), "");
  }
});

test("release and promotion workflows route private runs to managed-release", () => {
  for (const file of ["release.yml", "promote.yml", "merge-on-green.yml", "image-tag.yml"]) {
    const select = route(file, { "release.yml": "release", "promote.yml": "promote", "merge-on-green.yml": "merge", "image-tag.yml": "tag" }[file]);
    assert.equal(select({ privateRepo: false, runner: "managed-linux" }), "ubuntu-26.04");
    for (const runner of ["managed-release", "managed-light", "managed-small", "managed-linux", "managed-mac"])
      assert.equal(select({ runner }), "managed-release", `${file} ${runner}`);
    assert.equal(select({ runner: "managed-arm64", release: "managed-arm64" }), "managed-arm64", file);
  }
});

test("public promotion accepts a standard hosted Linux image", () => {
  const select = route("promote.yml", "promote");
  assert.equal(select({ privateRepo: false, hosted: "ubuntu-26.04" }), "ubuntu-26.04");
  assert.equal(select({ privateRepo: false, hosted: "managed-light", runner: "managed-light" }), "ubuntu-26.04");
  assert.equal(select({ hosted: "ubuntu-26.04", runner: "managed-light" }), "managed-release");
});

const maintenanceRouteJobs = {
  "check.yml": ["plan", "registry", "check", "join"],
  "image.yml": ["image"],
  "merge-stops.yml": ["stops"],
  "nextest-shards.yml": ["archive", "shard"],
  "recipe.yml": ["plan", "recipe"],
  "source-version.yml": ["ready"],
  "security.yml": ["security"],
};

test("every workflow job using maintenance lanes is covered by runner-label tests", () => {
  const observed = {};
  for (const name of readdirSync(folder).filter((entry) => entry.endsWith(".yml")).sort()) {
    const count = [...read(name).matchAll(/^    runs-on:[^\n]*(?:\n      [^\n]+)*/gm)]
      .filter((match) => match[0].includes("-maintenance")).length;
    if (count > 0) observed[name] = count;
  }
  const expected = Object.fromEntries(
    Object.entries(maintenanceRouteJobs).map(([file, jobs]) => [file, jobs.length]),
  );
  assert.deepEqual(observed, expected);
});

test("bot-only private PR jobs use the maintenance lane except on release/* branches", () => {
  const check = route("check.yml", "check");
  const plan = route("check.yml", "plan");
  const join = route("check.yml", "join");
  const recipe = route("recipe.yml", "recipe");
  const mergeStops = route("merge-stops.yml", "stops");
  const nextestArchive = route("nextest-shards.yml", "archive");
  const nextestShard = route("nextest-shards.yml", "shard");
  const registry = route("check.yml", "registry");
  const image = route("image.yml", "image");
  const sourceVersion = route("source-version.yml", "ready");
  const bot = { actor: "renovate[bot]", author: "Bot", sender: "Bot", profile: "linux-x64" };
  const maintenanceBranches = ["", "renovate/example", "dependabot/cargo/example", "renovate/release/example"];
  const releaseBranches = ["release/source-version/v1.0.0", "release/pin-example", "Release/v1.0.0"];
  const workRoutes = [check, recipe, nextestArchive, nextestShard, image, sourceVersion];
  const lightRoutes = [plan, join, mergeStops, route("security.yml", "security"), route("recipe.yml", "plan")];

  for (const runner of ["managed-light", "managed-small", "managed-linux", "managed-bounded"]) {
    const expectedLight = runner === "managed-bounded" ? "managed-bounded" : "managed-light";
    for (const select of workRoutes) {
      for (const headRef of maintenanceBranches)
        assert.equal(select({ ...bot, runner, headRef }), runner + "-maintenance", `${runner} ${headRef}`);
      for (const headRef of releaseBranches)
        assert.equal(select({ ...bot, runner, headRef }), runner, `${runner} ${headRef}`);
      assert.equal(select({ ...bot, runner, headRef: "renovate/example", triggeringActor: "developer" }), runner);
      assert.equal(select({ ...bot, runner, headRef: "renovate/example", sender: "User", actor: "developer" }), runner);
      assert.equal(select({ ...bot, runner, headRef: "renovate/example", author: "User" }), runner);
      assert.equal(select({ ...bot, runner, event: "push" }), runner);
      assert.equal(select({ ...bot, runner, event: "release" }), runner);
      assert.equal(select({ ...bot, runner, headRef: "renovate/example", privateRepo: false }), "ubuntu-26.04");
    }
    assert.equal(check({ ...bot, runner, event: "workflow_dispatch", provider: "ours" }), runner);
    assert.equal(check({ ...bot, runner, headRef: "renovate/example", labels: ["runner:github:linux-x64"] }), "ubuntu-26.04");
    assert.equal(check({ ...bot, runner, headRef: "release/source-version/v1.0.0", labels: ["runner:github:linux-x64"] }), "ubuntu-26.04");
    assert.equal(sourceVersion({ ...bot, runner, headRef: "release/source-version/v1.0.0", labels: ["runner:github"] }), "ubuntu-26.04");
    for (const light of lightRoutes) {
      for (const headRef of maintenanceBranches)
        assert.equal(light({ ...bot, runner, light: expectedLight, headRef }), expectedLight + "-maintenance", `${runner} ${headRef}`);
      for (const headRef of releaseBranches)
        assert.equal(light({ ...bot, runner, light: expectedLight, headRef }), expectedLight, `${runner} ${headRef}`);
      assert.equal(light({ ...bot, runner, light: expectedLight, headRef: "renovate/example", triggeringActor: "developer" }), expectedLight);
    }
  }
  for (const [runner, profile] of [["managed-mac", "macos-arm64"], ["managed-windows", "windows-x64"]]) {
    for (const select of [check, recipe, nextestArchive, nextestShard]) {
      for (const headRef of maintenanceBranches)
        assert.equal(select({ ...bot, runner, profile, headRef }), runner + "-maintenance");
      for (const headRef of releaseBranches)
        assert.equal(select({ ...bot, runner, profile, headRef }), runner);
    }
    assert.equal(recipe({ ...bot, runner, profile, event: "push" }), runner);
  }
  for (const headRef of maintenanceBranches)
    assert.equal(registry({ ...bot, headRef }), "managed-small-maintenance");
  for (const headRef of releaseBranches)
    assert.equal(registry({ ...bot, headRef }), "managed-small");
  assert.equal(registry({ ...bot, event: "push" }), "managed-small");
  assert.equal(check({ ...bot, runner: "managed-arm64", headRef: "renovate/example" }), "managed-arm64");
  assert.equal(check({ ...bot, runner: "managed-release", headRef: "release/pin-example" }), "managed-release");
  assert.equal(check({ ...bot, group: "short", partRunners: { short: "managed-light" },
    headRef: "release/source-version/v1.0.0" }), "managed-light");
});

test("caller inputs override configured lanes and unset inputs use the configured labels", () => {
  const check = route("check.yml", "check");
  const light = route("check.yml", "plan");
  const registry = route("check.yml", "registry");
  const release = route("release.yml", "release");
  const index = route("image-index.yml", "index");
  const selectRegistry = route("select-registry-input.yml", "select");
  const unset = { runner: "" };
  assert.equal(check(unset), "managed-linux");
  assert.equal(index(unset), "managed-linux");
  assert.equal(light(unset), "managed-light");
  assert.equal(light({ runner: "managed-work", vars: { NDDEV_CI_RUNNER_LIGHT: "" } }), "managed-work");
  assert.equal(light({ light: "custom-light" }), "custom-light");
  assert.equal(registry({ runner: "some-other-label" }), "managed-small");
  assert.equal(registry({ registry: "custom-registry" }), "custom-registry");
  assert.equal(selectRegistry({ registry: "custom-registry" }), "custom-registry");
  assert.equal(selectRegistry({ privateRepo: false }), "ubuntu-26.04");
  assert.equal(release(unset), "managed-release");
  assert.equal(release({ release: "custom-release" }), "custom-release");
  assert.equal(check({ ...unset, group: "check", partRunners: { check: "custom-part" } }), "custom-part");
  const bot = { actor: "renovate[bot]", author: "Bot", sender: "Bot" };
  assert.equal(check({ ...bot, runner: "managed-linux", maintenance: "[]" }), "managed-linux");
  assert.equal(check({ ...bot, runner: "custom-work" }), "custom-work");
  assert.equal(check({ ...bot, runner: "custom-work", maintenance: '["custom-work"]' }), "custom-work-maintenance");
  assert.equal(check({ ...bot, runner: "managed-linux", vars: { NDDEV_CI_RUNNER_MAINTENANCE: "" } }), "managed-linux");
});
