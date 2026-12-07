import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadRegistrySource, resolveToolDigest } from "../lib/registry-resolve.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

function walk(dir, results = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, results);
    else results.push(path.relative(root, full).split(path.sep).join("/"));
  }
  return results;
}

const reusableWorkflows = [
  ".github/workflows/check.yml",
  ".github/workflows/recipe.yml",
  ".github/workflows/merge-stops.yml",
  ".github/workflows/security.yml",
  ".github/workflows/image.yml",
  ".github/workflows/image-index.yml",
  ".github/workflows/nextest-shards.yml",
  ".github/workflows/promote.yml",
  ".github/workflows/release.yml",
  ".github/workflows/image-tag.yml",
  ".github/workflows/merge-on-green.yml",
  ".github/workflows/registry.yml",
  ".github/workflows/provenance.yml",
  ".github/workflows/source-version.yml",
  ".github/workflows/select-registry-input.yml",
];

test("reusable library files hold zero hardcoded tool/SDK/image versions or binary SHA-256 digests", () => {
  assert.equal(existsSync(path.join(root, "actions/recipe/just.json")), false, "actions/recipe/just.json must be removed");
  assert.equal(existsSync(path.join(root, "lib/hosted-compat-pins.mjs")), false);

  const actionFiles = walk(path.join(root, "actions")).filter((rel) => /\.(yml|yaml|mjs|json)$/.test(rel));
  const libFiles = walk(path.join(root, "lib"))
    .filter((rel) => rel.endsWith(".mjs"));

  const forbiddenPatterns = [
    [/^\s*(?:TRUFFLEHOG|KINGFISHER|OSV_SCANNER|SYFT|GRYPE|TRIVY|BETTERLEAKS|POUTINE|ACTIONLINT|ZIZMOR|COMMITTED|SHELLCHECK|JSCPD)_(?:VERSION|SHA256_[A-Z0-9]+):\s*["']?[0-9a-f]/m, "hardcoded tool version or SHA-256 env pin"],
    [/^\s*version:\s*v?\d+\.\d+\.\d+\s*$/m, "hardcoded action tool version input"],
    [/moby\/buildkit:v?\d+\.\d+\.\d+@sha256:[0-9a-f]{64}/, "hardcoded BuildKit image pin"],
    [/\bbetterleaksVersion\s*=\s*["']\d+\.\d+\.\d+["']/, "hardcoded betterleaks version constant"],
    [/["'`][a-f0-9]{64}["'`]/, "hardcoded SHA-256 digest"],
    [/["'`]v?\d+\.\d+\.\d+(?:\.\d+)?(?:[+-][0-9A-Za-z.-]+)?["'`]/, "hardcoded tool or SDK version"],
  ];

  for (const rel of [...reusableWorkflows, ...actionFiles, ...libFiles]) {
    const content = read(rel);
    for (const [pattern, label] of forbiddenPatterns) {
      // The OCI format, repository release numbering and loopback are protocol values.
      const source = label === "hardcoded tool or SDK version" && rel.endsWith(".mjs")
        ? content.replace(/(imageLayoutVersion !== )"1\.0\.0"/g, "$1formatVersion")
          .replace(/(initial = |initial: input\("initial-version"\) \|\| )"0\.1\.0"/g, "$1initialVersion")
          .replaceAll('"127.0.0.1"', "loopback")
        : content;
      if (label === "hardcoded tool or SDK version" && !rel.endsWith(".mjs")) continue;
      const match = source.match(pattern);
      assert.equal(match?.[0], undefined, `${rel} contains ${label}`);
    }
  }
});

test("every preparation reusable workflow receives protected registry input ahead of preparation", () => {
  for (const wf of [
    ".github/workflows/check.yml",
    ".github/workflows/recipe.yml",
    ".github/workflows/merge-stops.yml",
    ".github/workflows/security.yml",
    ".github/workflows/image.yml",
    ".github/workflows/image-index.yml",
    ".github/workflows/image-tag.yml",
    ".github/workflows/nextest-shards.yml",
  ]) {
    const text = read(wf);
    assert.match(text, /^      registry-commit:$/m, `${wf} declares registry-commit`);
    const expectedPasses = {
      "check.yml": ["", "", "registry-snapshot-", "secret"],
      "nextest-shards.yml": ["registry-snapshot-", "registry-snapshot-"],
      "recipe.yml": ["registry-snapshot-"],
    }[path.basename(wf)] ?? [""];
    for (const ordinal of ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"]) {
      const secret = "REGISTRY_SNAPSHOT_" + ordinal.toUpperCase();
      assert.ok(text.includes(`      ${secret}:\n        description: Protected environment snapshot fragment.\n        required: false\n`),
        `${wf} declares optional ${secret}`);
      const expression = "${{ secrets." + secret + " }}";
      const expected = expectedPasses.map((prefix) =>
        prefix === "secret" ? `${secret}: ${expression}` : `${prefix}${ordinal}: ${expression}`);
      const actual = text.split("\n").map((line) => line.trim()).filter((line) => line.endsWith(expression));
      assert.deepEqual(actual, expected, `${wf} forwards ${secret} at every pass site`);
    }
    assert.match(text, /environment:\s*\$\{\{ (?:inputs\.mode != 'public-hosted' && github\.event\.repository\.private && )?inputs\.registry-commit != '' && format\('registry-input-\{0\}', inputs\.registry-commit\) \|\| '' \}\}/, `${wf} binds registry-input environment`);
  }

  // Inside actions/prepare, registry-input runs strictly ahead of frontend, managed-sdk, hosted-sdk and image-builder.
  const prepare = read("actions/prepare/action.yml");
  const receiver = read("actions/registry-input/action.yml");
  for (const ordinal of ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth"]) {
    const declaration = (name) => new RegExp(`^  ${name}:\\n    description: [^\\n]+\\n    default: ''$`, "m");
    assert.match(receiver, declaration(ordinal));
    assert.match(prepare, declaration("registry-snapshot-" + ordinal));
    assert.ok(prepare.includes("        " + ordinal + ": ${{ inputs.registry-snapshot-" + ordinal + " }}"));
  }
  const regPos = prepare.indexOf("uses: $/actions/registry-input");
  assert.notEqual(regPos, -1, "actions/prepare invokes $/actions/registry-input");
  for (const target of ["uses: $/actions/frontend", "uses: $/actions/managed-sdk", "uses: $/actions/hosted-sdk", "uses: $/actions/image-builder"]) {
    const targetPos = prepare.indexOf(target);
    assert.ok(regPos < targetPos, `actions/prepare must run registry-input before ${target}`);
  }

  // In merge-stops, security and image workflows, registry-input runs strictly ahead of tool/builder setup.
  for (const [wf, beforeTarget] of [
    [".github/workflows/merge-stops.yml", "uses: $/actions/merge-stops"],
    [".github/workflows/security.yml", "uses: $/actions/security-tools"],
    [".github/workflows/image.yml", "uses: $/actions/image-builder"],
    [".github/workflows/image-index.yml", "uses: $/actions/buildx-client"],
  ]) {
    const text = read(wf);
    const regPosWf = text.indexOf("uses: $/actions/registry-input");
    const nextPos = text.indexOf(beforeTarget);
    assert.ok(regPosWf !== -1 && nextPos !== -1 && regPosWf < nextPos, `${wf} must run registry-input before ${beforeTarget}`);
  }
});

test("only hosted and standalone jobs receive the release manifest without a snapshot", () => {
  assert.equal(loadRegistrySource({RUNNER_ENVIRONMENT: "self-hosted"}), null);
  assert.equal(loadRegistrySource({RUNNER_ENVIRONMENT: "self-hosted"}, {managed: false}), null);
  assert.equal(loadRegistrySource({SDK_RUNNER_ENVIRONMENT: "github-hosted", SDK_MANAGED: "true"}), null);
  assert.throws(() => loadRegistrySource({NDDEV_CI_REGISTRY_SNAPSHOT: "relative"}), /must be an absolute path/);
  assert.throws(() => loadRegistrySource({
    RUNNER_ENVIRONMENT: "self-hosted", NDDEV_CI_REGISTRY_SNAPSHOT: "relative",
  }), /must be an absolute path/);
  const hosted = loadRegistrySource({RUNNER_ENVIRONMENT: "github-hosted"});
  assert.equal(hosted.schema_version, 1);
  assert.match(resolveToolDigest(hosted, "just", {target: "linux-x64"}).sha256, /^[a-f0-9]{64}$/);
});
