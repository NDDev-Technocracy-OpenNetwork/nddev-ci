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

function route(file, job) {
  const block = read(file).split("# runner-profile:" + job + "\n    runs-on: >-\n")[1].split(/\n    \S/)[0];
  const expression = block.trim().slice(3, -2)
    .replaceAll("github.event.pull_request.labels.*.name", "github.event.pull_request.labels")
    .replaceAll("inputs.runner-profile", "inputs['runner-profile']")
    .replaceAll("inputs.hosted-runner", "inputs['hosted-runner']");
  // The emitted expressions use only these four actions primitives and boolean selection.
  const evaluate = new Function("github", "inputs", "matrix", "contains", "format", "fromJSON", "startsWith", "return (" + expression + ")");
  return (options = {}) => {
    const { profile = "", runner = "managed-example", hosted = "", group = "", partRunners = {}, mode = "auto" } = options;
    return evaluate(githubContext(options),
      { runner, mode, "runner-profile": profile, "hosted-runner": hosted, "part-runners": JSON.stringify(partRunners) },
      { part: { group } },
      (values, value) => values.includes(value), (form, value) => form.replace("{0}", value), JSON.parse, startsWith);
  };
}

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
    const mac = {runner:"nddev-macos", profile:"macos-arm64"};
    assert.equal(select({...mac, labels:["runner:github:macos-arm64"]}), "nddev-linux-light");
    assert.equal(select({...mac, labels:["runner:github:linux-arm64"]}), profileHostedLabels["linux-arm64"]);
    const windows = {runner:"example-windows", profile:"windows-x64"};
    assert.equal(select({...windows, target:"windows-x64", event:"workflow_dispatch"}), "nddev-linux-light");
    assert.equal(select({...windows, target:"linux-x64", event:"workflow_dispatch"}), profileHostedLabels["linux-x64"]);
    assert.equal(select({runner:"nddev-linux-standart", profile:"linux-x64"}), "nddev-linux-light");
    assert.equal(select({runner:"nddev-linux-small", profile:"linux-x64"}), "nddev-linux-light");
    assert.equal(select({runner:"nddev-linux-light"}), "nddev-linux-light");
    assert.equal(select({runner:"nddev-linux-light", labels:["runner:github:linux-x64"]}), profileHostedLabels["linux-x64"]);
  }
});

test("a private check can opt in to per-part runner labels", () => {
  const select = route("check.yml", "check");
  const partRunners = { check: "nddev-linux-light", test: "nddev-linux-standart" };
  const args = { event: "push", partRunners, profile: "linux-x64" };
  assert.equal(select({ ...args, group: "check" }), "nddev-linux-light");
  assert.equal(select({ ...args, group: "test" }), "nddev-linux-standart");
  assert.equal(select({ ...args, group: "build" }), "managed-example");
  assert.equal(select({ ...args, group: "short", event: "pull_request" }), "managed-example");
  assert.equal(select({ ...args, group: "short", event: "pull_request", partRunners: { short: "nddev-linux-light" } }),
    "nddev-linux-light");
  assert.equal(select({ ...args, group: "short", event: "pull_request", partRunners: { short: "nddev-linux-light" },
    actor: "renovate[bot]", author: "Bot", sender: "Bot" }), "nddev-linux-light-maintenance");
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
    assert.equal(select({mode: "public-hosted", hosted: "ubuntu-latest"}), "ubuntu-latest");
    assert.equal(select({mode: "contour", labels: ["runner:github"]}), "managed-example");
    assert.equal(select({mode: "auto", labels: ["runner:github"]}), "ubuntu-24.04");
    assert.equal(select({mode: "contour", privateRepo: false}), "");
    assert.equal(select({mode: "invalid"}), "");
  }
});

function inlineRoute(file, jobLine) {
  const line = read(file).split("\n").find((entry) => entry.includes(jobLine));
  assert.ok(line, `missing runs-on in ${file}`);
  const expression = line.split("runs-on:")[1].trim().slice(3, -2)
    .replaceAll("github.event.pull_request.labels.*.name", "github.event.pull_request.labels")
    .replaceAll("inputs.hosted-runner", "inputs['hosted-runner']");
  const evaluate = new Function("github", "inputs", "contains", "fromJSON", "startsWith", "return (" + expression + ")");
  return (options = {}) => {
    const { runner = "nddev-linux-release", hosted = "ubuntu-24.04", provider = "ours" } = options;
    return evaluate(githubContext({ ...options, provider }),
      { runner, "hosted-runner": hosted }, (values, value) => values.includes(value), JSON.parse, startsWith);
  };
}

test("release and promotion workflows route private runs to nddev-linux-release", () => {
  for (const file of ["release.yml", "promote.yml", "merge-on-green.yml", "image-tag.yml"]) {
    const select = inlineRoute(file, "runs-on:");
    assert.equal(select({ privateRepo: false, runner: "nddev-linux-standart" }), "ubuntu-24.04");
    for (const runner of ["nddev-linux-release", "nddev-linux-light", "nddev-linux-small", "nddev-linux-standart", "nddev-macos"])
      assert.equal(select({ runner }), "nddev-linux-release", `${file} ${runner}`);
    assert.equal(select({ runner: "nddev-linux-arm64" }), "nddev-linux-arm64", file);
  }
});

test("public promotion accepts a standard hosted Linux image", () => {
  const select = inlineRoute("promote.yml", "runs-on:");
  assert.equal(select({ privateRepo: false, hosted: "ubuntu-26.04" }), "ubuntu-26.04");
  assert.equal(select({ privateRepo: false, hosted: "nddev-linux-light", runner: "nddev-linux-light" }), "ubuntu-24.04");
  assert.equal(select({ hosted: "ubuntu-26.04", runner: "nddev-linux-light" }), "nddev-linux-release");
});

const maintenanceRouteJobs = {
  "check.yml": ["plan", "registry", "check", "join"],
  "image.yml": ["image"],
  "merge-stops.yml": ["stops"],
  "nextest-shards.yml": ["archive", "shard"],
  "recipe.yml": ["recipe"],
  "source-version.yml": ["ready"],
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
  const image = inlineRoute("image.yml", "runs-on:");
  const sourceVersion = inlineRoute("source-version.yml", "runs-on:");
  const bot = { actor: "renovate[bot]", author: "Bot", sender: "Bot", profile: "linux-x64" };
  const maintenanceBranches = ["", "renovate/example", "dependabot/cargo/example", "renovate/release/example"];
  const releaseBranches = ["release/source-version/v1.0.0", "release/pin-example", "Release/v1.0.0"];
  const workRoutes = [check, recipe, nextestArchive, nextestShard, image, sourceVersion];
  const lightRoutes = [plan, join, mergeStops];

  for (const runner of ["nddev-linux-light", "nddev-linux-small", "nddev-linux-standart", "nddev-linux-bounded"]) {
    const expectedLight = runner === "nddev-linux-bounded" ? "nddev-linux-bounded" : "nddev-linux-light";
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
      assert.equal(select({ ...bot, runner, headRef: "renovate/example", privateRepo: false }), "ubuntu-24.04");
    }
    assert.equal(check({ ...bot, runner, event: "workflow_dispatch", provider: "ours" }), runner);
    assert.equal(check({ ...bot, runner, headRef: "renovate/example", labels: ["runner:github:linux-x64"] }), "ubuntu-24.04");
    assert.equal(check({ ...bot, runner, headRef: "release/source-version/v1.0.0", labels: ["runner:github:linux-x64"] }), "ubuntu-24.04");
    assert.equal(sourceVersion({ ...bot, runner, headRef: "release/source-version/v1.0.0", labels: ["runner:github"] }), "ubuntu-24.04");
    for (const light of lightRoutes) {
      for (const headRef of maintenanceBranches)
        assert.equal(light({ ...bot, runner, headRef }), expectedLight + "-maintenance", `${runner} ${headRef}`);
      for (const headRef of releaseBranches)
        assert.equal(light({ ...bot, runner, headRef }), expectedLight, `${runner} ${headRef}`);
      assert.equal(light({ ...bot, runner, headRef: "renovate/example", triggeringActor: "developer" }), expectedLight);
    }
  }
  for (const [runner, profile] of [["nddev-macos", "macos-arm64"], ["nddev-windows", "windows-x64"]]) {
    for (const select of [check, recipe, nextestArchive, nextestShard]) {
      for (const headRef of maintenanceBranches)
        assert.equal(select({ ...bot, runner, profile, headRef }), runner + "-maintenance");
      for (const headRef of releaseBranches)
        assert.equal(select({ ...bot, runner, profile, headRef }), runner);
    }
    assert.equal(recipe({ ...bot, runner, profile, event: "push" }), runner);
  }
  for (const headRef of maintenanceBranches)
    assert.equal(registry({ ...bot, headRef }), "nddev-linux-small-maintenance");
  for (const headRef of releaseBranches)
    assert.equal(registry({ ...bot, headRef }), "nddev-linux-small");
  assert.equal(registry({ ...bot, event: "push" }), "nddev-linux-small");
  assert.equal(check({ ...bot, runner: "nddev-linux-arm64", headRef: "renovate/example" }), "nddev-linux-arm64");
  assert.equal(check({ ...bot, runner: "nddev-linux-release", headRef: "release/pin-example" }), "nddev-linux-release");
  assert.equal(check({ ...bot, group: "short", partRunners: { short: "nddev-linux-light" },
    headRef: "release/source-version/v1.0.0" }), "nddev-linux-light");
});
