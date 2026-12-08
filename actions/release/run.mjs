// Publishes one immutable GitHub Release of the exact commit that its full check on the
// integration branch verified, reusing that check's artifacts instead of building again.
// Every step reconciles what already exists, so a rerun completes the same release once.
import { createHash } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  mkdirSync,
  lstatSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { isTransientHttpResponse } from "../../lib/oci-artifacts.mjs";
import {
  ReleaseError,
  artifactNames,
  checkFiles,
  checksums,
} from "../../lib/release.mjs";
import { resolveRelease, tagCommit } from "../../lib/release-version.mjs";
import { client, qualifyWorkflows, recheck, transferArtifacts, writeUpstreamReason } from "../../lib/qualification.mjs";

const refuse = (message, options) => {
  throw new ReleaseError(message, options);
};

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

function assetMatchesFile(asset, file) {
  return Boolean(
    asset &&
    asset.name === file.name &&
    asset.state !== "starter" &&
    asset.size === file.size &&
    asset.digest === `sha256:${file.sha256}`,
  );
}

// Uploads one file onto a draft release with bounded transient retries. On a 5xx or transport
// failure, re-reads the draft release to accept an already-finished asset or delete a partial
// starter asset before retrying from a fresh stream.
export async function uploadDraftAsset(
  github,
  { repository, release, file, attempts = 3, backoffMs = (attempt) => 250 * attempt, timeout = 300000 },
) {
  const upload = release.upload_url.replace(/\{.*\}$/, "");
  const route = `${upload}?name=${encodeURIComponent(file.name)}`;

  const reconcilePartial = async () => {
    const current = await github.json("GET", `/repos/${repository}/releases/${release.id}`);
    if (current && Array.isArray(current.assets)) release.assets = current.assets;
    const found = (release.assets ?? []).find((asset) => asset.name === file.name);
    if (!found) return { done: false };
    if (assetMatchesFile(found, file)) return { done: true, asset: found };
    if (current?.draft === false || !release.draft)
      refuse(`Published release differs from its verified file ${file.name}.`);
    await github.json("DELETE", `/repos/${repository}/releases/assets/${found.id}`, { optional: true });
    release.assets = (release.assets ?? []).filter((asset) => asset.id !== found.id);
    return { done: false };
  };

  for (let attempt = 1; ; attempt++) {
    let cause = "";
    let upstreamReason = "";
    try {
      const response = await github.request("POST", route, {
        upload: true,
        timeout,
        raw: {
          headers: { "Content-Type": "application/octet-stream", "Content-Length": String(file.size) },
          body: createReadStream(file.path),
        },
      });
      if (response.ok) {
        let uploaded;
        try {
          uploaded = await response.json();
        } catch (error) {
          if (error instanceof SyntaxError) refuse(`GitHub returned malformed upload metadata for ${file.name}.`);
          cause = "interrupted upload response";
          upstreamReason = "github-transport";
        }
        if (!cause) {
          if (!assetMatchesFile(uploaded, file)) refuse(`GitHub recorded different bytes for ${file.name}.`);
          release.assets = [...(release.assets ?? []).filter((asset) => asset.name !== file.name), uploaded];
          return uploaded;
        }
      } else {
        await response.body?.cancel();
        if (isTransientHttpResponse(response)) {
          cause = `HTTP ${response.status}`;
          upstreamReason = "github-5xx";
        } else {
          refuse(
            `Uploading ${file.name} failed with HTTP ${response.status}.`,
            response.status >= 500 && response.status < 600 ? { upstreamReason: "github-5xx" } : undefined,
          );
        }
      }
    } catch (error) {
      if (error instanceof ReleaseError && error.upstreamReason === "github-transport") {
        const detail = /\(([^)]+)\)\.$/.exec(error.message);
        cause = detail ? detail[1] : "transport error";
        upstreamReason = "github-transport";
      } else {
        throw error;
      }
    }

    const reconciled = await reconcilePartial();
    if (reconciled.done) return reconciled.asset;
    if (attempt >= attempts)
      refuse(
        `Uploading ${file.name} failed after ${attempt} attempt${attempt === 1 ? "" : "s"} (${cause}).`,
        { upstreamReason },
      );
    const wait = backoffMs(attempt);
    if (wait > 0) await delay(wait);
  }
}

export async function main(env = process.env, { uploadBackoffMs } = {}) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
  const environment = (name) =>
    env[name] || refuse(`The runner did not provide ${name}.`);
  const repository = environment("GITHUB_REPOSITORY");
  const sha = environment("GITHUB_SHA");
  const ref = environment("GITHUB_REF");
  const temp = environment("RUNNER_TEMP");
  const workflow = input("check-workflow") || "ci.yml";
  const waitMinutes = Number(input("wait-minutes") || "30");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(workflow))
    refuse("check-workflow must be a workflow file name in .github/workflows.");
  if (!Number.isInteger(waitMinutes) || waitMinutes < 0 || waitMinutes > 120)
    refuse("wait-minutes must be a whole number from 0 to 120.");
  if (ref !== "refs/heads/main")
    refuse("A release publishes only commits of main.");
  const api = input("api-url") || environment("GITHUB_API_URL");
  const github = client(input("github-token") || refuse("A token is required."), api, {retryReads: true});

  const fallbackActorId = env.NDDEV_BRANCH_FALLBACK_ACTOR_ID;
  // 1. The newest full check of this exact commit on the integration branch.
  const qualifications = await qualifyWorkflows(github, {sha, repository, workflowPath: `.github/workflows/${workflow}`, branch: "dev"},
    input("required-workflows"), {waitMinutes, fallbackActorId});
  const qualified = qualifications[0];
  const recheckAll = () => Promise.all(qualifications.map((proof, index) =>
    recheck(github, proof, {fallbackActorId: index === 0 ? fallbackActorId : undefined})));
  const run = {id: qualified.run_id, run_attempt: qualified.run_attempt,
    html_url: `${env.GITHUB_SERVER_URL || "https://github.com"}/${repository}/actions/runs/${qualified.run_id}`};
  console.log(`Qualified by ${run.html_url} (attempt ${run.run_attempt}).`);

  // 2. The verified artifacts of that attempt, without a new build.
  const names = artifactNames(input("artifacts"));
  const parent = path.join(temp, "nddev-ci-release");
  mkdirSync(parent, {recursive: true, mode: 0o700});
  const folder = path.join(parent, sha);
  let files = [];
  if (names.length) {
    const transferred = await transferArtifacts(github, qualified, names.join("\n"), folder, {
      apiUrl: input("artifact-api-url"),
      token: input("artifact-token"),
      githubToken: input("github-token"),
      actor: env.GITHUB_ACTOR || "x-access-token",
      registryUrl: env.NDDEV_CI_OCI_REGISTRY_URL || undefined,
      env,
      fallbackActorId,
    });
    files = transferred.files;
  } else mkdirSync(folder, {recursive: true, mode: 0o700});
  const planned = checkFiles(files);
  if (planned.length) {
    const sums = path.join(folder, "SHA256SUMS");
    writeFileSync(sums, checksums(planned), { flag: "wx", mode: 0o600 });
    const stat = lstatSync(sums);
    planned.push({ name: "SHA256SUMS", path: sums, size: stat.size, sha256: await sha256(sums) });
  }

  // Product metadata and any declared pre-release stage are checked before a tag or release can be created.
  const { version, prerelease, previousTag } = await resolveRelease(github, {
    repository,
    sha,
    files,
    metadata: input("release-metadata"),
    explicit: input("version"),
    initial: input("initial-version") || "0.1.0",
    minimumVersion: env["INPUT_MINIMUM-VERSION"] ?? "",
    prereleaseFile: input("prerelease-file"),
  });
  await recheckAll();
  const settingsToken = input("immutable-settings-token");
  const settingsClient = settingsToken ? client(settingsToken, api, {retryReads: true}) : github;
  await settingsClient.read(`/repos/${repository}/immutable-releases`, {}, async (response) => {
    if (response.status === 200) {
      const settings = await response.json();
      if (settings?.enabled === true) return;
    } else {
      await response.body?.cancel();
    }
    if (response.status === 200 || response.status === 404)
      refuse("Enable immutable releases in the repository settings before publishing.");
    if (response.status === 403 && !settingsToken) {
      console.log("::notice::Skipped the pre-tag immutable release settings check because the workflow token lacks Administration read.");
      return;
    }
    refuse(`Could not check immutable release settings (HTTP ${response.status}).`,
      response.status >= 500 && response.status < 600 ? {upstreamReason: "github-5xx"} : undefined);
  });
  const tag = `v${version}`;

  // 4. The tag never moves: it is created at this commit or must already point here.
  const existingTag = await github.json("GET", `/repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`, {
    optional: true,
  });
  if (existingTag) {
    if ((await tagCommit(github, repository, existingTag.object)) !== sha) refuse(`Tag ${tag} points to another commit.`);
  } else
    await github.json("POST", `/repos/${repository}/git/refs`, {
      body: { ref: `refs/tags/${tag}`, sha },
    });

  // 5. One draft release receives and verifies every file before it is published.
  let release = await github.json("GET", `/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, {
    optional: true,
  });
  if (!release) {
    const listed = await github.json("GET", `/repos/${repository}/releases?per_page=100`);
    release = listed.find((item) => item.tag_name === tag) ?? null;
  }
  if (!release) {
    const notesBody = { tag_name: tag, target_commitish: sha };
    if (prerelease && previousTag) notesBody.previous_tag_name = previousTag;
    const notes = await github.json("POST", `/repos/${repository}/releases/generate-notes`, {
      body: notesBody,
    });
    release = await github.json("POST", `/repos/${repository}/releases`, {
      body: {
        tag_name: tag,
        target_commitish: sha,
        draft: true,
        prerelease,
        name: `${repository.split("/")[1]} ${version}`,
        body: `${notes.body}\n\nVerified by ${run.html_url}.\n`,
      },
    });
  }
  const allowed = new Map(planned.map((file) => [file.name, file]));
  for (const asset of release.assets ?? [])
    if (!allowed.has(asset.name)) refuse(`Release ${tag} holds an unexpected file ${asset.name}.`);
  for (const file of planned) {
    const existing = (release.assets ?? []).find((asset) => asset.name === file.name);
    if (assetMatchesFile(existing, file)) continue;
    if (!release.draft) refuse(`Published release ${tag} differs from its verified file ${file.name}.`);
    if (existing) {
      await github.json("DELETE", `/repos/${repository}/releases/assets/${existing.id}`, { optional: true });
      release.assets = (release.assets ?? []).filter((asset) => asset.id !== existing.id);
    }
    await uploadDraftAsset(github, {
      repository,
      release,
      file,
      ...(uploadBackoffMs ? { backoffMs: uploadBackoffMs } : {}),
    });
  }
  await recheckAll();
  if (release.draft) {
    const route = `/repos/${repository}/releases/${release.id}`;
    await github.json("PATCH", route, {
      body: { draft: false, prerelease, make_latest: prerelease ? "false" : "true" },
    });
    release = await github.json("GET", route);
  }
  if (release?.draft !== false || release.immutable !== true)
    refuse(`Published release ${tag} is not immutable.`);
  if (Boolean(release.prerelease) !== prerelease)
    refuse(`Published release ${tag} disagrees on prerelease status.`);

  const output = environment("GITHUB_OUTPUT");
  appendFileSync(
    output,
    `state=published\nversion=${version}\ntag=${tag}\nprerelease=${prerelease}\nurl=${release.html_url}\n`,
  );
  appendFileSync(
    environment("GITHUB_STEP_SUMMARY"),
    `### ${prerelease ? "Pre-release" : "Release"} ${tag}\n\n${release.html_url}\n\nCommit \`${sha}\`, verified by ${run.html_url}; ${planned.length} files.\n`,
  );
  console.log(`Published ${release.html_url}.`);
  return { state: "published", version, tag, prerelease, url: release.html_url };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    writeUpstreamReason(error);
    const message = error instanceof ReleaseError ? error.message : "Release failed before completion.";
    console.log(`::error::${message.replace(/[\r\n%]/g, " ")}`);
    process.exitCode = 1;
  });
