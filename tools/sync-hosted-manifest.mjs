import { readFileSync, writeFileSync } from "node:fs";
import { parseToml } from "../lib/toml.mjs";

// Exact public sources form the export boundary. Registry notes, consumers and requirements never
// enter the release manifest, even for an allowlisted technology.
const androidRepository = "https://dl.google.com/android/repository/repository2-3.xml";
const releases = (repository) => `https://github.com/${repository}/releases`;
const publicSources = {
  actionlint: releases("rhysd/actionlint"),
  "android-build-tools": androidRepository,
  "android-cmake": androidRepository,
  "android-cmdline-tools": androidRepository,
  "android-ndk": androidRepository,
  "android-platform": androidRepository,
  "android-platform-tools": androidRepository,
  betterleaks: releases("betterleaks/betterleaks"),
  biome: "https://registry.npmjs.org/@biomejs/biome",
  buildkit: releases("moby/buildkit"),
  buildx: releases("docker/buildx"),
  bun: releases("oven-sh/bun"),
  "cargo-audit": "https://crates.io/crates/cargo-audit",
  "cargo-deny": "https://crates.io/crates/cargo-deny",
  "cargo-nextest": "https://crates.io/crates/cargo-nextest",
  "cargo-shear": "https://crates.io/crates/cargo-shear",
  committed: releases("crate-ci/committed"),
  dart: "https://storage.googleapis.com/dart-archive/channels/stable/release/latest/VERSION",
  dotnet: "https://builds.dotnet.microsoft.com/dotnet/release-metadata/releases-index.json",
  "flutter+dart": "https://storage.googleapis.com/flutter_infra_release/releases/releases_linux.json",
  go: "https://go.dev/dl/?mode=json",
  grype: releases("anchore/grype"),
  jdk: "https://api.adoptium.net/v3/info/available_releases",
  jscpd: releases("kucherenko/jscpd"),
  just: releases("casey/just"),
  kingfisher: releases("mongodb/kingfisher"),
  lychee: releases("lycheeverse/lychee"),
  node: "https://nodejs.org/dist/index.json",
  oasdiff: releases("oasdiff/oasdiff"),
  "osv-scanner": releases("google/osv-scanner"),
  poutine: releases("boostsecurityio/poutine"),
  python: "https://www.python.org/api/v2/downloads/release/",
  ruby: "https://cache.ruby-lang.org/pub/ruby/index.txt",
  rust: "https://static.rust-lang.org/dist/channel-rust-stable.toml",
  "sentry-cli": releases("getsentry/sentry-cli"),
  shellcheck: releases("koalaman/shellcheck"),
  syft: releases("anchore/syft"),
  trivy: releases("aquasecurity/trivy"),
  trufflehog: releases("trufflesecurity/trufflehog"),
  uv: releases("astral-sh/uv"),
  zizmor: releases("zizmorcore/zizmor"),
};

const sha = /^[a-f0-9]{64}$/;
const versionPattern = /^[0-9]+(?:\.[0-9]+){1,3}(?:[+-][0-9A-Za-z.-]+)?$/;
const roles = ["latest", "previous", "compat", "lts", "held"];

function publicDigest(name, target, spec) {
  const oci = target === "oci" && name === "buildkit";
  const native = /^(linux|darwin|win32)-(x64|arm64)$/.test(target);
  const assetPattern = oci ? /^moby\/buildkit:v?[0-9A-Za-z._-]+$/ : /^[0-9A-Za-z_][0-9A-Za-z._+-]*$/;
  if (!(oci || native) || !assetPattern.test(spec?.asset ?? "") || !sha.test(spec?.sha256 ?? "")) {
    throw new Error(`Invalid public digest for ${name} on ${target}.`);
  }
  const result = { asset: spec.asset, sha256: spec.sha256 };
  for (const field of ["id", "size", "binary_size"]) {
    if (Number.isSafeInteger(spec[field]) && spec[field] > 0) result[field] = spec[field];
  }
  if (sha.test(spec.binary_sha256 ?? "")) result.binary_sha256 = spec.binary_sha256;
  return result;
}

function syncTechnologies(registry, existing) {
  const technologies = {};
  for (const [name, source] of Object.entries(publicSources).sort()) {
    const entry = registry[name];
    if (!entry || entry.source !== source || !["tool", "toolchain", "image"].includes(entry.kind))
      throw new Error(`Registry entry ${name} must use its approved public upstream source.`);
    const lines = entry.lines.map(({role, version}) => ({role, version}));
    const latest = lines.filter((line) => line.role === "latest");
    const previous = lines.filter((line) => line.role === "previous");
    if (lines.some((line) => !roles.includes(line.role) || !versionPattern.test(line.version)) ||
        new Set(lines.map((line) => line.version)).size !== lines.length ||
        (latest.length !== 1 && !(lines.length === 1 && lines[0].role === "held")) || previous.length > 1)
      throw new Error(`Registry entry ${name} has invalid hosted version lines.`);

    const digests = {};
    for (const {version} of lines) {
      const oldEntry = existing[name]?.source === source ? existing[name].digests?.[version] ?? {} : {};
      const newEntry = entry.digests?.[version] ?? {};
      const targets = [...new Set([...Object.keys(oldEntry), ...Object.keys(newEntry)])].sort();
      if (!targets.length) continue;
      digests[version] = Object.fromEntries(targets.map((target) => {
        const incoming = newEntry[target];
        const old = oldEntry[target];
        const spec = incoming && old?.asset === incoming.asset && old.sha256 === incoming.sha256
          ? { ...old, ...incoming }
          : incoming ?? old;
        return [target, publicDigest(name, target, spec)];
      }));
    }
    technologies[name] = {kind: entry.kind, source, lines, ...(Object.keys(digests).length ? {digests} : {})};
  }
  return technologies;
}

const [input, check] = process.argv.slice(2);
if (!input || process.argv.length > 4 || (check !== undefined && check !== "--check"))
  throw new Error("Usage: node tools/sync-hosted-manifest.mjs technologies.toml [--check]");
const file = new URL("../hosted-manifest.json", import.meta.url);
const existing = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const registry = parseToml(readFileSync(input, "utf8")).technologies;
const technologies = syncTechnologies(registry, JSON.parse(existing).technologies);
const content = JSON.stringify({schema_version: 1, technologies}, null, 2) + "\n";
if (!check) writeFileSync(file, content);
else if (existing !== content) throw new Error("hosted-manifest.json differs from the public registry entries.");
