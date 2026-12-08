import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { branchSha, includesCandidate, selectPromotion } from "../../lib/promotion.mjs";
import { client, qualifyWorkflows, qualificationWorkflows, recheck, transferArtifacts, writeUpstreamReason } from "../../lib/qualification.mjs";
import { ReleaseError, UnversionedError } from "../../lib/release.mjs";
import { releaseVersion } from "../../lib/release-version.mjs";

const readInput = (environment, name) => environment[`INPUT_${name.toUpperCase()}`] || "";

export async function main(environment = process.env) {
  const input = (name) => readInput(environment, name);
  const token = input("github-token");
  if (!token) throw new Error("A read token is required to choose the commit.");
  const github = client(token, environment.GITHUB_API_URL, {retryReads: true});
  const fallbackActorId = environment.NDDEV_BRANCH_FALLBACK_ACTOR_ID;
  const source = input("source-branch") || "dev";
  const target = input("target-branch") || "main";
  const requestedSha = input("sha");
  const workflows = qualificationWorkflows(`.github/workflows/${input("check-workflow") || "ci.yml"}`, input("required-workflows"));
  const result = await selectPromotion(github, {
    repository: environment.GITHUB_REPOSITORY,
    workflowPath: `.github/workflows/${input("check-workflow") || "ci.yml"}`,
    requiredWorkflows: input("required-workflows"), fallbackActorId,
    source, target, sha: requestedSha,
  });
  const prereleaseFile = input("prerelease-file").trim();
  if (result.state === "ready" && (input("release-metadata") || prereleaseFile || workflows.length > 1 || requestedSha)) {
    const requiredRecoveryWorkflows = result.recoveredEvidence.map(({workflowPath}) => workflowPath);
    const qualifications = await qualifyWorkflows(github, {repository: environment.GITHUB_REPOSITORY,
      sha: result.sha, workflowPath: workflows[0], branch: source},
    input("required-workflows"), {waitMinutes: 0, fallbackActorId, requiredRecoveryWorkflows});
    for (const evidence of result.recoveredEvidence) {
      const current = qualifications.find(({workflowPath}) => workflowPath === evidence.workflowPath);
      if (Object.entries(evidence).some(([key, value]) => current?.[key] !== value))
        throw new ReleaseError("A newer run or attempt replaced the recovered selection.");
    }
    if (input("release-metadata") || prereleaseFile) {
      let files = [];
      let parent;
      try {
        if (input("release-metadata")) {
          const temp = environment.RUNNER_TEMP;
          if (!temp) throw new Error("The runner did not provide RUNNER_TEMP.");
          mkdirSync(temp, {recursive: true});
          parent = mkdtempSync(path.join(temp, "nddev-ci-promotion-"));
          const transferred = await transferArtifacts(github, qualifications[0], input("artifacts"), path.join(parent, "checked"), {
            githubToken: token,
            actor: environment.GITHUB_ACTOR || "x-access-token",
            registryUrl: environment.NDDEV_CI_OCI_REGISTRY_URL || undefined,
            env: environment,
            fallbackActorId,
          });
          files = transferred.files;
        }
        result.version = await releaseVersion(github, {
          repository: environment.GITHUB_REPOSITORY,
          sha: result.sha,
          files,
          metadata: input("release-metadata"),
          prereleaseFile,
        });
      } catch (error) {
        if (!(error instanceof UnversionedError)) throw error;
        Object.assign(result, {state: "unversioned", reason: error.message, sha: null});
      } finally { if (parent) rmSync(parent, {recursive: true, force: true}); }
    }
    if (result.state === "ready") {
      const [currentTarget] = await Promise.all([
        branchSha(github, environment.GITHUB_REPOSITORY, target),
        ...qualifications.map((qualified, index) =>
          recheck(github, qualified, {fallbackActorId: index === 0 ? fallbackActorId : undefined,
            recoveryRequiresFullJob: index === 0})),
      ]);
      if (currentTarget !== result.target_sha) {
        if (!await includesCandidate(github, environment.GITHUB_REPOSITORY, result.sha, currentTarget))
          throw new ReleaseError(`The ${target} branch moved during promotion qualification.`);
        console.log(`The ${target} branch at ${currentTarget} already includes qualified commit ${result.sha}.`);
        Object.assign(result, {state: "current", sha: null});
      }
    }
  }
  for (const {sha, state, reason} of result.skipped ?? []) console.log(`Passed over ${sha}: ${state}. ${reason}`);
  appendFileSync(environment.GITHUB_OUTPUT, `state=${result.state}\nsha=${result.sha ?? ""}\n`);
  console.log(result.state === "ready" ? `Promoting ${result.sha}, checked by run ${result.run_id}.`
    : result.state === "current" ? "Nothing new to promote."
    : result.state === "unversioned" ? `::notice::${result.reason}`
    : requestedSha ? `Commit ${requestedSha} does not have a passed check yet.`
    : "No new commit has a passed check yet.");
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    writeUpstreamReason(error);
    console.error(`::error::${error.message.replace(/[\r\n%]/g, " ")}`);
    process.exitCode = 1;
  });
