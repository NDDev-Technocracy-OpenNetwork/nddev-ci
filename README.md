# NDDev CI

Reusable checks, builds and publication through a project's own `just` commands.
Projects own their checks and artifacts; this library prepares the execution tools,
runs those commands and enforces the merge and release boundaries.

Copy a caller from [examples](examples) and replace `RELEASE_COMMIT` and `RELEASE_VERSION`
with the commit SHA and tag of the [latest release](https://github.com/NDDev-Technocracy-OpenNetwork/nddev-ci/releases/latest).
Let Renovate or Dependabot update the pin. Each workflow and action declaration documents its inputs.

## Runner modes

[check.yml](.github/workflows/check.yml) and [recipe.yml](.github/workflows/recipe.yml) accept
`mode: auto` (the default), `contour`, or `public-hosted`.

- **Contour** runs on managed runners. The protected registry snapshot selects versions from the
  managed SDK. Existing callers without a snapshot can use exact SDK selections and preinstalled
  runner tools. Bare SDK and tool names require the protected snapshot.
- **Public hosted** runs on GitHub-hosted runners. The library release includes
  [hosted-manifest.json](hosted-manifest.json), which supplies the task runner, SDKs, check tools,
  security scanners and image builder. A project can select SDKs by name. The
  [public caller](examples/public-ci.yml) needs only the release commit and the names of its SDKs.

Auto selects the managed path for private repositories and the hosted path for public repositories.
An approved private GitHub-hosted fallback uses the hosted manifest for tool setup. Explicit
version inputs are still available for projects that need to select a particular accepted line.

## Entry points

| Workflow | Purpose |
| --- | --- |
| [check.yml](.github/workflows/check.yml) | Project checks and merge stops |
| [merge-stops.yml](.github/workflows/merge-stops.yml) | The same stops beside a project's existing jobs |
| [recipe.yml](.github/workflows/recipe.yml) | One project recipe in a native platform matrix |
| [nextest-shards.yml](.github/workflows/nextest-shards.yml) | Opt-in cargo-nextest archive build and parallel shard test execution |
| [image.yml](.github/workflows/image.yml) | Build a native container image and push it by source commit |
| [image-index.yml](.github/workflows/image-index.yml) | Combine native amd64 and arm64 image digests into one OCI index |
| [source-version.yml](.github/workflows/source-version.yml) | Require a trusted readiness status before full-build fan-out |
| [promote.yml](.github/workflows/promote.yml) | Move `main` forward to the newest `dev` commit whose full check passed, then start the release |
| [merge-on-green.yml](.github/workflows/merge-on-green.yml) | Merge a labelled pull request once every check of its head passed |
| [release.yml](.github/workflows/release.yml) | Publish the exact verified commit and its files as an immutable GitHub Release |
| [image-tag.yml](.github/workflows/image-tag.yml) | Give the checked image digest its release tag without rebuilding |
| [registry.yml](.github/workflows/registry.yml) | Publish released files to crates.io or PyPI through trusted publishing |
| [provenance.yml](.github/workflows/provenance.yml) | Attest artifacts of a public repository's build |
| [security.yml](.github/workflows/security.yml) | Daily secrets, dependency, licence, SBOM and image scans |

## Protected exact-input recipes

[protected-recipe.yml](.github/workflows/protected-recipe.yml) runs a private project's recipe against
approved immutable Git inputs on an enrolled managed Linux runner. The caller pins a released
commit, keeps its ordinary check workflow, and calls the protected recipe alongside that check.

The repository administrator configures the following Actions variables at repository scope:

| Variable | Value |
| --- | --- |
| `NDDEV_CI_EXACT_INPUT_REPOSITORY_ID` | Numeric ID of the enrolled private caller |
| `NDDEV_CI_EXACT_INPUT_WORKFLOW` | Caller workflow path, including `.github/workflows/` |
| `NDDEV_CI_EXACT_INPUT_BRANCH` | Approved push branch and PR base |
| `NDDEV_CI_EXACT_INPUT_ACTORS` | JSON array of approved numeric account IDs as strings |
| `NDDEV_CI_EXACT_INPUT_RUNNER` | Approved managed Linux runner label |
| `NDDEV_CI_EXACT_INPUT_ENVIRONMENT` | Existing protected environment name |

The job condition checks this policy against the GitHub event before GitHub assigns a runner or
admits the job to the environment. It admits pushes to the approved branch and open
same-repository pull requests against that branch from approved authors and triggering actors.
A rerun requested by a different actor is excluded. The normal required check verifies a positive
receipt for the current workflow attempt. A PR-capable environment also requires trusted
repository writers and runners. GitHub
environment branch policies apply to refs. A writer who can edit workflows on an admitted ref
can invoke that environment through a different job. Exclude pull request refs from the
environment if the repository permits untrusted branch writers.

Configure `NDDEV_CI_EXACT_INPUT_SOURCES` in the protected environment as a JSON array of
`{"repository":"example/source-one","commit":"0123456789abcdef0123456789abcdef01234567"}` records.
Add `"history":true` for a source whose recipe needs its commit history. The environment secret
`EXACT_INPUT_READ_KEYS` contains an exact repository line followed by its read-only GitHub deploy
key in OpenSSH format, repeated for each enrolled source. Use a distinct read-only deploy key
registered to each indicated repository. Pass the secret by name and set no repository or
organization fallback of the same name.

```yaml
jobs:
  check:
    if: ${{ !cancelled() }}
    needs: compare
    uses: NDDev-Technocracy-OpenNetwork/nddev-ci/.github/workflows/check.yml@RELEASE_COMMIT
    permissions:
      contents: read
    with:
      require-protected-recipe: true
      protected-recipe-receipt: ${{ needs.compare.result == 'success' && needs.compare.outputs.receipt || '' }}

  compare:
    uses: NDDev-Technocracy-OpenNetwork/nddev-ci/.github/workflows/protected-recipe.yml@RELEASE_COMMIT
    permissions:
      contents: read
      packages: write
    secrets:
      EXACT_INPUT_READ_KEYS: ${{ secrets.EXACT_INPUT_READ_KEYS }}
    with:
      manifest: config/exact-inputs.toml
      recipe: compare-inputs
      report-files: |
        comparison.json
        differences.txt
```

The tracked TOML declares the same complete set of repositories and commits. The library reads
these identities from `inputs`. The project owns any additional manifest fields.

```toml
schema-version = 1

[inputs.source-one]
repository = "example/source-one"
commit = "0123456789abcdef0123456789abcdef01234567"
```

A pinned checkout supplies the manifest as data. The acquisition step verifies the checkout and
source pins and fetches into fresh bare repositories named by repository basename. SSH verifies the server and uses only the key
registered for the current source. Each key is removed after its fetch. Shared preparation and
comparison start after acquisition and cleanup succeed. The recipe receives the input and report
directories as two positional arguments.

The workflow keeps up to sixteen explicitly named regular report files, with a combined size up to
sixteen MiB, in the caller's private OCI package. A passing recipe must leave every named file.
A failing recipe keeps the named files it left. The workflow removes staged inputs and reports
from the runner in job cleanup.

Add the receipt inputs to the caller's existing required check. The `!cancelled()` condition runs
that check when comparison fails or skips. A receipt must bind the current repository, checkout
SHA, run ID and attempt. Rerun the whole workflow when a new attempt needs a fresh receipt.

## Multi-architecture images

Use [image.yml](.github/workflows/image.yml) once per native Linux platform with the same
`image` name, `push: true` and `arch-tag: true`. On hosted runners, select
`ubuntu-26.04` for amd64 and `ubuntu-26.04-arm` for arm64 with `hosted-runner`.
The Ubuntu 24.04 labels (`ubuntu-24.04` and `ubuntu-24.04-arm`) remain accepted.
Each build on a non-PR event pushes `sha-<commit>-<arch>` and returns the digest of
its OCI index, which includes provenance and SBOM attestations.

Call [image-index.yml](.github/workflows/image-index.yml) in a job that needs both builds.
Pass their `digest` outputs as `amd64-digest` and `arm64-digest`. Use this job only
on trusted non-PR events that push both images: pull requests do not push images,
and the index workflow itself writes to GHCR without an event guard.
All three caller jobs need `contents: read` and `packages: write` permissions.

| Index input | Meaning |
| --- | --- |
| `image` | Required image name below `ghcr.io/<owner>/`, matching both builds |
| `amd64-digest`, `arm64-digest` | Required, distinct `sha256:<digest>` values from the native builds of the same commit |
| `tag` | Optional index tag; defaults to `sha-<commit>` |
| `runner` | Managed runner label for private repositories; defaults to `vars.NDDEV_CI_RUNNER`. Public repositories use `ubuntu-26.04` |
| `registry-commit` | Optional exact protected registry commit, with the corresponding snapshot secrets |
| `buildx-version` | Optional exact hosted Buildx version; otherwise resolved from the selected registry or hosted manifest |

The index workflow does not rebuild the images. It verifies that the resulting index
contains one Linux image for each architecture and two attestation manifests. It returns
`digest` and `reference` (the GHCR image by index digest).
Keep the default index tag so [image-tag.yml](.github/workflows/image-tag.yml) can give
that exact index its release version without rebuilding.
See the runnable [image index smoke workflow](.github/workflows/image-index-smoke.yml)
for the two native build jobs and their dependent index job. Use the same release commit
for both reusable workflows in a caller.

## Prepared source

A caller that prepares version metadata before its full build calls `source-version.yml`
once and makes its full-build jobs depend on it. Ordinary pull requests retain their short
checks. Other events require `success` on the exact commit for the configured status
`context` and immutable numeric `creator-id`, within `maximum-statuses` records, including history.
Missing, pending, failed, foreign, malformed or incomplete status histories fail immediately.
The gate neither waits nor writes a status, changes source or authorizes a release. The trusted
producer owns preparation and must bind its output to that commit before writing readiness.

`actions/require-status` exposes the same read-only predicate for a custom frame. It returns
`state`, `sha` and `status-id` only after a complete bounded inventory passes. The library's
`source-version-smoke.yml` exercises real API statuses in its own isolated fixture context;
that context does not represent a project's readiness or a required project check.

## Building blocks

Every job of `check.yml` and `recipe.yml` is the same frame around the project's command:

1. [prepare](actions/prepare/action.yml): report path checks, checkout, outside telemetry off,
   the artifact registry, private reads, the task runner, SDKs, native tool assets, caches and
   in-job image builds.
2. The project's own `just` command.
3. [complete](actions/complete/action.yml), whatever the result: the deployment artifact, reports
   and the check that each was left, failure diagnostics, the read-token revocation and the job
   record.

A project job that cannot use an entry point yet takes the same two actions, so it is prepared
and recorded like the rest. `complete` takes the job's status and the outcome of the project's
own steps, and records a later failure of its own artifact or reports as the job's.

## A pull request's native leg

A native leg, such as a macOS job, runs in the full check of the base branch. A caller declares
which changes need it before merge, and a pull request that matches runs it too:

- `pull-request-paths` lists path globs, one per line, matched with Node's
  `path.posix.matchesGlob`. `**` and `*` skip names that start with a dot unless the glob names
  them, as in `.github/**`.
- `pull-request-content` lists literal texts, one per line. A changed file whose content in the
  proposed merge contains one of them matches, so a test added to a file that already branches by
  platform runs the leg.

Only the declaration decides. A change to workflows, lockfiles or root configuration runs the leg
when the caller lists it, such as `Cargo.lock` or `.github/**`. A light Linux job reads the change
before a native runner is taken: an unreadable diff runs the leg, an empty one skips it and a
malformed declaration fails the run. Pushes, merge queues, manual runs and an empty declaration
run the leg as before.

```yaml
  macos:
    uses: NDDev-Technocracy-OpenNetwork/nddev-ci/.github/workflows/recipe.yml@RELEASE_COMMIT # RELEASE_VERSION
    permissions:
      contents: read
    with:
      runner-profile: macos-arm64
      recipe: verify-macos
      pull-request-paths: |
        **/*macos*
        **/platform/**
      pull-request-content: cfg(target_os
```

A caller that writes its own native job from [prepare](actions/prepare/action.yml) and
[recipe](actions/recipe/action.yml) plans it with [native-plan](actions/native-plan/action.yml)
in a light job of its own and gates the native job on its output:

```yaml
  macos-plan:
    runs-on: ubuntu-26.04
    permissions:
      contents: read
    outputs:
      run: ${{ steps.plan.outputs.run }}
    steps:
      - id: plan
        uses: NDDev-Technocracy-OpenNetwork/nddev-ci/actions/native-plan@RELEASE_COMMIT # RELEASE_VERSION
        with:
          pull-request-paths: '**/*macos*'
          pull-request-content: cfg(target_os

  macos:
    needs: macos-plan
    if: needs.macos-plan.outputs.run == 'true'
    # The native job's runs-on and steps stay as they are.
```

## Project checks

| Event | Commands |
| --- | --- |
| Pull request with CI or build-input changes | `just verify` |
| Ordinary pull request | `just check`, then `just test` if declared, including aliases |
| Merge group (`merge_group`) | `just check` and `just test` by default, or `just verify` with `merge-group-full-check: true` |
| Push to `dev`, or manual run | `just verify` |

`setup: true` runs `just setup` first. A missing optional test recipe is allowed;
a failed command or invalid justfile fails the job. Changes to workflows (including pins), local
actions, build and check recipes, toolchains, manifests or lockfiles select full verification.
An unavailable diff also selects full verification. The existing required PR check name stays
the same, and the full PR check uses the PR's permissions and skips artifact publication.
New pull request pushes cancel
their superseded checks, recipes and image builds. Merge queue runs (`merge_group`) report the same required check names as pull requests, including
when the short-check job runs `just verify`. They skip deployment artifact publication and are
never cancelled mid-flight. On a branch
such as `dev`, one run executes at a time and a newer push waits behind it, replacing
any push already waiting; releases are never cancelled.

### The full check in parts

By default a full check runs `verify` inside one `full check` job without scheduling separate
planner or join jobs. Inside that job, `verify` is decomposed into its dependency-grouped parts
from `just --dump --dump-format json` so per-part step receipts reuse already verified parts (such
as `check` and `test` from a pull request) and `just setup` runs once. Set `parallel-parts: true`
to run independent post-`check` parts concurrently inside that single job when their workspace
outputs do not collide.

Projects with independent subtrees can optionally set `part-paths` to a JSON map from part group
IDs to repository-relative path prefixes (for example `'{"api":["services/api"],"web":["apps/web"]}'`).
Path filtering is strictly fail-safe: release refs, unavailable or empty diffs, edits to workflows,
justfiles, lockfiles or root configuration files, and any file outside the declared prefixes run
every part. Unmapped parts and artifact-producing parts (when `artifact` is configured) always run.

### Sharded cargo-nextest runs

Repositories whose Rust test execution exceeds roughly 90 to 120 seconds on a single runner can
opt into [nextest-shards.yml](.github/workflows/nextest-shards.yml). It builds the locked nextest
archive once (`cargo nextest archive --locked`), transfers the archive as an immutable GHCR OCI
artifact for private repositories (or a short-lived workflow artifact for public repositories),
and executes deterministic `slice:m/n` or `hash:m/n` shards in parallel (the deprecated `count`
partitioner is rejected).

When a project needs independent parts on different runners (`part-runners`) or opts into
multi-job fan-out (`split-full-check: true`), the full check runs a light `plan` job, each part as
its own job, and joins them into one result named `full check`:

- A part that another part needs, directly or through its own dependencies, runs in that part's
  job, as `just image test-image`, so nothing runs twice and the declared order holds. A part that
  reads what another part leaves names that part as its dependency, as `just` itself requires of
  a recipe run alone.
- `verify` runs as one `full check` job when it has commands of its own, parameters, a recipe after
  `&&`, a computed, variadic or option-like argument, fewer than two independent parts, or when
  the caller names `reports`, which the job running `verify` must leave. Callers
  that always run the whole recipe can set `whole-full-check: true`.
- Every part uses the same inputs, setup, SDKs and caches. Private projects can set `part-runners`
  to a JSON object such as `'{"check":"managed-light"}'` so architecture-independent lint and
  format parts use a lighter class while native build and test parts stay on `runner`. The part ID
  is its first recipe's name with punctuation other than `-` and `_` replaced by hyphens (`short`
  for a pull request's short check). Unmapped parts use `runner` or the configured work variable. The plan, join and GitHub-hosted
  selection keep their own routes. One run of each part runs on a branch at a time; a newer push's waiting part replaces an
  older waiting one.
- In split mode, the deployment `artifact` is kept by the part whose recipes left it; the joined
  result fails unless exactly one part did. Diagnostics are kept per part. Promotion reads the run
  as before.

Use `check.yml` for this standard path. A project with existing command jobs calls
`merge-stops.yml` beside them. Use `recipe.yml` for a native matrix, with a declared
recipe, optional preparation recipe and literal arguments as a JSON string array.
Each matrix platform gives its artifact a distinct name. Workflow artifacts that carry a
checked build to release or deployment are kept for three days by default. Use
`artifact-days` for a deployment that needs a longer handoff. GitHub also applies the
repository's retention limit.

Use `retain-runs: true` when a project requires a verdict for every run. This gives
`check.yml`, `merge-stops.yml`, `recipe.yml`, `image.yml`, `select-registry-input.yml`
and `source-version.yml` a separate concurrency group for each run. Callers with extra
local jobs can also set workflow-level `concurrency:` (as in
[examples/ci.yml](examples/ci.yml)) using a group prefix distinct from `nddev-ci-`.

Subscribe the caller's pull request trigger to opened, synchronize, reopened, labeled and edited
events, as in the example. Editing a title or description reruns the metadata checks.
The authorship stop rejects generated assistant signatures and machine coauthor trailers in
the introduced commits, including merge commits, and in the title/description. Bot requests
receive the same check. Human coauthors, cryptographic signatures, tool-version discussion and
quoted examples remain valid. For a fork that mirrors its upstream on a branch in this repository,
set `upstream-branch` (such as `upstream/main`) on `check.yml` or `merge-stops.yml` so commits
already in that branch's Git ancestry are skipped while the fork's own commits, merge commits and
pull request text are still checked. It reads Git objects and event data without executing project code
or requesting another permission.

[artifact-traces](actions/artifact-traces/action.yml) inspects a directory, tar archive or OCI
image archive against the shared pattern policy in `lib/client-traces-policy.json` (also used by
the authorship check) and rejects agent instruction files, harness directories, harness binaries
and generated signatures. `image.yml` runs this check before pushing when `check-artifact-traces`
is enabled (the default), and `lib/images.mjs` checks every canonical OCI archive it produces.

The PR merge stops scan secrets in the changed commits, dangerous workflows and newly
introduced fixed critical dependency vulnerabilities, running the independent read-only stops
concurrently on one Linux runner. On full Linux checkouts, `check.yml` defaults to
`inline-merge-stops: true` and runs those stops in a temporary worktree before the project
commands in `short check`; sparse checkouts and non-Linux runners fall back to the separate
`merge-stops` job automatically. Set `inline-merge-stops: false` (or `retain-separate-merge-stops: true`)
when the separate context is still required.
Commit messages and the pull request's text are checked as warnings that never stop a merge, and so are the tracked lines that build
against what a managed runner gives a job ([build-conventions](actions/build-conventions/action.yml)):
- setting `GRADLE_USER_HOME`, which replaces the runner's persistent Gradle home; Gradle's settings
  go in `GRADLE_OPTS` as `-Dorg.gradle.*`, and a proxy as `-Dhttps.proxyHost` and
  `-Dhttps.proxyPort`, since the JVM ignores `HTTPS_PROXY`;
- an image build without `$NDDEV_CI_IMAGE_BUILD_FLAGS`, whose `RUN` steps take the builder's default
  network past the package mirror, where a package manager can stall for minutes; set
  `images: true` and build with the flags, as the in-job image builds below say;
- an exported local layer cache, which costs its export on every run while the library's builder
  shares layers between jobs on the machine;
- `cargo clippy -- -D warnings`, which invalidates Cargo build caches; set
  `CARGO_BUILD_WARNINGS=deny` instead (also exported by default by [prepare](actions/prepare/action.yml)).
Dependency comparison reads the exact proposed merge and its own base from Git,
runs no project installers, and scans both against the same vulnerability data.
Existing findings remain diagnostics. Native source packages without a registry version stay
counted and appear explicitly in the receipt; matched advisories are checked normally.
Missing or malformed metadata and unavailable scanners still fail.
The stops fetch complete history for authorship and the exact blob contents needed for the change.
Use `sparse-merge-stops: true` with `check.yml`, or `sparse-checkout: true` directly with
`merge-stops.yml`, to keep only `.github` and the root merge-stop policy files in its worktree.
Use this for repositories with retained payloads when their local action metadata lives in
`.github`. The project check's own sparse checkout is configured independently.
Set `openapi-schema` in `check.yml` or `merge-stops.yml` to enforce the compatibility of a
self-contained OpenAPI JSON or YAML file. The check compares the proposed merge with its
qualified base. Add the schema to the base branch before enabling this check.

After a project's .jscpd.json is on its base branch, set new-clones: true in check.yml or
merge-stops.yml to reject new code clones. The job scans the proposed merge and compares it with
the exact base using the base's .jscpd.json. Existing clones stay in the baseline. The enabled job
needs the full checkout, including files the pull request did not change.

The library declares its planner speed budget in `.nddev-ci-planner-speed.json` on the base
branch. The merge stop measures the planner at the exact base and checked merge on one runner.
It takes the median CPU time of five batches for each source and rejects a slowdown beyond the
declared margin.

The message rules leave out a commit whose author is exactly Dependabot: it writes one long line
for a grouped update and offers no setting for it. A repository's own `committed.toml` replaces
the default rules whole.

The release's `scan-before-push.zip` contains a local Git pre-push entry point. Install
`nddev-ci/tools/scan-before-push.mjs` with its adjacent library files and pass Git's remote name,
destination and ref updates to it. It uses Node 24, Python 3.11 or later and Betterleaks 1.10.1.
Existing ref updates exclude their advertised old commits. New refs use the remote's default
branch as their base. Both the local hook and the PR stop scan commit patches, including merge
commits, and load the scanner policy from the published base.

The same archive includes tools/scan-source-secrets.mjs for an offline source check. Pass edited
paths for an edit hook or omit paths for a local check of changes and untracked files. The scan
reads the policy at the worktree's common base with origin/dev, or uses the built-in policy when
there is no published base. It reports the file, line and rule for findings on new lines.

The release also publishes `prepare-source-secrets.mjs` for project setup. Pin this file by SHA-256
and run `node prepare-source-secrets.mjs <destination> <release-tag> <archive-sha256>`. The command
verifies the chosen `scan-before-push.zip` and prepares its scanner beside the supported Betterleaks
binary. Use a destination per archive pin. Put its `bin` first on PATH when running
`tools/scan-source-secrets.mjs`. Preparation uses the artifact registry when configured.

The same archive includes `tools/check-new-clones.mjs`, the local form of the `new-clones`
merge stop. Both run one comparison from `lib/new-clones.mjs`: jscpd in a clean worktree of the
compared commit, under the base's committed `.jscpd.json`, with `--baseline-from-ref` at the
merge base. The tool compares the working tree, untracked files included, or `--commit <rev>`,
with its merge base with `--base` (default `origin/dev`). It prints the stop's JSON line for each
new clone and exits 1. Without `.jscpd.json` on the base it says the stop is not enabled and exits
0. The stop checks the proposed merge; for the same result, merge the current base into the branch
first. `node nddev-ci/tools/check-new-clones.mjs prepare` installs the pinned jscpd into the
archive's `bin` on Linux x64 or ARM64, from the manifest or the protected snapshot through the
artifact registry when configured. Elsewhere put that version on PATH or pass `--jscpd`. A
project's `just check` or pre-push hook calls it after a fetch of the base:

```just
check:
    git fetch --quiet origin dev
    node "$NDDEV_CI_TOOLS/nddev-ci/tools/check-new-clones.mjs" --base origin/dev
```

For an admitted pre-push build with protected registry input, the launcher provides the lock path,
registry commit and snapshot digest through `NDDEV_CI_PRE_PUSH_REGISTRY_LOCK`,
`NDDEV_CI_PRE_PUSH_REGISTRY_COMMIT` and `NDDEV_CI_PRE_PUSH_REGISTRY_SHA256`. It supplies the
snapshot path as `NDDEV_CI_REGISTRY_SNAPSHOT`. The receiver checks the lock at the exact bundle
commit and copies the verified bytes into the job's own directory before it runs a recipe.

For a reviewed, deliberately synthetic fixture that has to be checked in, add one
`[[allowlists]]` entry to the base branch's `.betterleaks.toml`. Set `condition = "AND"`, match
the exact fixture path in `paths` and match the exact fake value in `regexes`. Anchor both
patterns with `^` and `$` and escape any regular expression metacharacters. Merge the
policy change first so that both scans can read it from the base. Prefer generating
fixture credentials at test runtime when their literal value has no purpose.

Daily security findings go to the job summary (bounded within 1 MiB, with finding counts and
scanner versions) and as a single-line JSON document in the job log (`schema_version: 1`,
`event.name: nddev_ci.security.report`). Public repositories also upload the same JSON document as
the `security-report-<attempt>` artifact, retained for 14 days; private repositories upload no
security report artifact. Each document records the run URL, scanner versions, finding counts and
every finding's scanner, kind, identifier, package/ecosystem, installed version, target, severity
(null when unavailable) and `fixed_versions` (empty when none are reported). OSV rows also retain
their matching affected ranges and severity scores; reported fixes are upstream range data, not a
qualified upgrade recommendation. Secret rows contain verification and source-location metadata,
never the matched value. The bounded summary may omit rows that remain in the structured JSON and
full run log. The workflow opens, edits and closes no issue; existing findings remain report-only
and scanner execution errors still fail the run.

The first attempt of a fixed daily UTC security schedule reports the nominal cron slot and
how late the security job started. The runner's measured queue time is shown separately when
available. To see GitHub's run creation delay and the time from creation to the first job, run
`just security-schedule owner/repository '17 3 * * *'` with an authenticated `gh`. An optional date
and workflow filename select a past slot or a caller whose workflow file has a different name.
Until a scheduled run appears in GitHub, the command reports that it may still be delayed.

The default licence list is declared in `security.yml`; a caller's `license-policy`
can supply its own `[licenses].allow`. OSV accepts identifiers, so a `WITH` entry
requires its base to be independently allowed too; exception-only policies fail. Unchanged
MPL/EPL dependencies retain their notice and source obligations; modified files need
review and corresponding source publication. LGPL stays outside the default: an
explicit policy for unchanged dynamic use must preserve replaceability, licence and
source information. Static linking or modifications need review. The scanner does
not infer these use and distribution conditions.

Checkout inputs support projects that read history or omit generated trees; `submodules` checks
out public submodules at their recorded commits for a superproject's checks, and `lfs: true`
downloads Git LFS objects during checkout (disabled by default in `check.yml`, `recipe.yml`,
`nextest-shards.yml` and `actions/prepare` so callers that do not opt in pay no extra checkout
work).
`diagnostics` uploads named workspace reports on failure in public repositories; private
repositories skip the upload and use the job log. Release artifacts are uploaded only after
successful non-PR checks.
`reports` checks that every named workspace report holds a file the job left, whether the job
passes or fails, pull requests included; any missing path fails the job even when another matched.
Public repositories also upload those reports for 14 days apart from release artifacts, while
private repositories verify them without uploading workflow artifacts. Both lists refuse absolute,
parent and hidden paths, so a project that writes reports to a hidden folder copies them to a
visible one.

`repository-token: true` gives the project's commands the job's own token as `GITHUB_TOKEN`, for
checks of the project's own private repository, such as a link check of its README. The token
reads only that repository's contents; GitHub masks it in logs, and the project keeps it out of
its reports.

### Protected registry input

`check.yml`, `recipe.yml`, `merge-stops.yml`, `security.yml`, `image.yml` and `nextest-shards.yml`
all accept `registry-commit` together with the four `REGISTRY_SNAPSHOT_*` secrets and receive the
protected snapshot ahead of tool, SDK and image-builder preparation (inside `actions/prepare` or
before `actions/merge-stops`, `actions/security-tools` and `actions/image-builder`). Use
`select-registry-input.yml` to read the commit from the tracked lock and pass it to each workflow.
The trusted publisher prepares the repository's `registry-input-<commit>` environment before that
source enters CI. It places the gzip-compressed, base64-encoded schema-1 snapshot in the environment
secrets `REGISTRY_SNAPSHOT_FIRST` through `REGISTRY_SNAPSHOT_FOURTH` and records its uncompressed
SHA-256 in the environment variable `REGISTRY_SNAPSHOT_SHA256`.

Map all four `REGISTRY_SNAPSHOT_*` names in the caller job's `secrets` section. The called job
loads the values from its selected protected environment, verifies the digest and commit, parses
`technologies.toml` directly in the embedded Node 24 runtime (with no Python dependency on Linux,
macOS or Windows), and exports the private regular file as `NDDEV_CI_REGISTRY_SNAPSHOT`. The input
action removes the file after the job.

All four job-needed technology kinds are installable and checkable from `NDDEV_CI_REGISTRY_SNAPSHOT`:
- `toolchain`: `toolchains` and `just` resolve their accepted versions from the snapshot; explicit
  `*-version` inputs are checked against the snapshot's accepted lines.
- `tool`: `tools` accepts bare registry names when a snapshot is present; managed runners take
  verified tools (`just`, merge-stop tools, daily security scanners and `osv-scanner`) from their
  managed tool cache at the exact version selected from the snapshot.
- `image`: `image.yml` checks Dockerfile base images (OS, toolchain and service container images)
  and `# syntax=` directives against the snapshot, and `actions/image-builder` verifies managed
  Buildx and hosted BuildKit/Buildx inputs against it.
- `action`: external GitHub Action commit pins in `.github/workflows` and local composite actions
  under `.github/actions` are checked against the snapshot's pinned `commit` SHAs, and actions can
  be materialized directly from snapshot commits.

Bare names select the latest line. Explicit selections on the previous accepted line succeed
and emit a notice with the latest version. Compatibility, LTS and held lines are still accepted.
The hosted manifest uses schema 1 and carries only public upstream entries. Refresh it with
`node tools/sync-hosted-manifest.mjs /path/to/technologies.toml` and add `--check` to compare the
committed file with the same input. Verified asset metadata is kept for the exact accepted version.

For a pull request or a push to `dev`, `check.yml` runs the protected technology registry check
when a protected registry commit is selected. On a private single-job Linux x64 managed check with
a full checkout, `check` runs that check inline after receiving the protected snapshot, avoiding a
separate job hop. On other platforms, hosted fallbacks, sparse checkouts or multi-job split runs,
`check.yml` runs a separate managed Linux x64 `technology registry` job. This input is for private
repositories and pull requests from branches in the same repository. The snapshot supplies the
CLI settings and the numeric repository, release and asset IDs with the archive's SHA-256.
The job downloads from the runner's gateway, verifies the compressed bytes, then reads the
checked source and its exact comparison commit. New unregistered choices and declarations outside
the accepted lines fail a pull request. Existing findings and findings on a `dev` push are
reported. An invalid snapshot, failed download or failed scan fails the check. The separate
registry job uses the managed runner even when the other jobs move to a GitHub-hosted runner.

### Gradle on a managed runner

After checkout, call `actions/gradle-mirror` before a job invokes its Gradle Wrapper.
Set `working-directory` to the directory that contains the wrapper, such as `android`
for a mobile build. The action keeps the runner's Gradle home and temporarily points
official wrapper distributions at the declared artifact registry. Put the publisher's
`distributionSha256Sum` in the checked-in wrapper properties. The wrapper still validates
the downloaded bytes, and the action restores the original properties after the job.

The action routes the supported public Maven Central, Google Maven, Gradle Plugin Portal
and Huawei repository URLs for dependency and plugin resolution. Existing repository
objects keep their position, content rules and credentials. Authenticated and custom
repositories use their own source. For settings plugins, declare the repositories in
`pluginManagement` before the plugins block. The hosted-runner path uses Gradle's ordinary
sources.

## Runners and SDKs

Public projects use the selected GitHub-hosted runner. For private projects the caller names
its managed runner labels through inputs or repository or organization configuration variables.
The names are chosen by the runner administrator, not by this library.

| Job lane | Input | Configuration variable |
| --- | --- | --- |
| Project commands, images, nextest and source version | `runner` | `NDDEV_CI_RUNNER` |
| Planning, joins, merge stops and daily scans | `runner-light` | `NDDEV_CI_RUNNER_LIGHT` |
| Protected registry selection and checks | `runner-registry` | `NDDEV_CI_RUNNER_REGISTRY` |
| Releases, promotions, image tags and merge-on-green | `runner-release` | `NDDEV_CI_RUNNER_RELEASE` |
| Classes that have a maintenance lane | `runner-maintenance` | `NDDEV_CI_RUNNER_MAINTENANCE` |

Check parts first use the label in `part-runners`, then `runner`, then the work variable.
Light jobs use their input, then the light variable, then the explicit work input.
Registry and release jobs use only their own input or variable. The registry lane needs Linux x64;
light jobs need Linux. Image builds need a Linux runner of the desired architecture.
The caller must configure each lane it uses before calling the workflow.

For private pull requests authored and triggered by a bot, managed jobs that support maintenance
append `-maintenance` to the selected label only if the label appears in the configured JSON
array (for example `["managed-linux","managed-light"]`). An explicit `runner-maintenance` array
overrides the variable; an empty configuration uses no maintenance labels.
A person's run or rerun, branch checks and bot-opened `release/*` pull requests use ordinary
labels. Hosted selections keep their existing route.

Configure `runner-profile` for each private `check.yml` or `recipe.yml` call that supports
profile-scoped GitHub-hosted runs. The caller listens for PR `labeled` events and declares the
optional string `runner-profile` alongside its `runner` choice in `workflow_dispatch`. Adding
`runner:github:<profile>` on a PR or dispatching with `runner=github` and
`runner-profile=<profile>` moves only matching jobs to a GitHub-hosted runner. Other jobs
continue to target their managed labels. Lightweight Linux jobs use `runner-light-profile` when set, otherwise `runner-profile`.
Declare the light profile separately when it differs from the work platform. The inline registry
check requires an explicit `linux-x64` work profile; otherwise it uses the registry lane.

The supported profiles are Linux x64, Linux ARM64, macOS ARM64 and Windows x64. Each
selects a standard GitHub-hosted image of the same platform.

Promotion and release qualify the exact branch, commit and configured workflow, checking the
newest run and revalidating its attempt before consuming artifacts. The repository or organization's
`NDDEV_BRANCH_FALLBACK_ACTOR_ID` can also qualify a `Contour hosted fallback` dispatch for the
primary workflow. Both actor IDs must match the configured App and its exact attempt must have a
successful `check / full check` job. Additional required workflows take their exact push checks.

For an owner-approved branch fallback, configure the caller as in the example and set
`NDDEV_BRANCH_FALLBACK_ACTOR_ID` to the scheduler App's numeric bot user ID. Operators invoke
`tools/hosted-fallback.mjs` using a scheduler App installation token in `GH_TOKEN` and that actor
ID in `NDDEV_BRANCH_FALLBACK_ACTOR_ID`. Pass the repository, workflow filename, branch, full SHA,
runner profile and push run ID in that order. The fallback has its own concurrency group for that commit. The operator command confirms that
GitHub created the eligible fallback before cancelling the same commit's push. Older commits keep
their push runs.

The unqualified PR label `runner:github` and a manual `runner: github` without a profile move the
whole check and its portable jobs. For a call without a profile, the manual selection uses the
default hosted Linux label. Public calls always use GitHub-hosted runners. A public recipe can use
`runner-profile` to select a standard image or set `hosted-runner` explicitly.
Public promotion uses `ubuntu-26.04` by default. Set `hosted-runner` on `promote.yml` to select
another standard Ubuntu 24.04 or 26.04 image.

[hosted-sdk](actions/hosted-sdk/action.yml) prepares only selected exact Node, Python,
uv, Bun, Rust, Temurin Java, Go, standalone Dart, stable Flutter, .NET, Ruby or Android SDK
versions (`android-sdk`, or `android` / `android-*` in `toolchains`) and selected
`name@version` command-line tools. [managed-sdk](actions/managed-sdk/action.yml) runs only the
managed validation and verification steps with no external setup actions or post-job cleanup
hooks; [prepare](actions/prepare/action.yml) routes managed runners there and external runners to
[hosted-sdk](actions/hosted-sdk/action.yml), which remains directly callable for compatibility.
Managed runners verify those selections against their prepared SDK, without sudo or global
installation. A managed SDK keeps every Python
line in uv's `UV_PYTHON_INSTALL_DIR`; the selected line goes first on `PATH` and becomes
`UV_PYTHON`. Without it, the `python` on `PATH` must have that version. External runners bootstrap
them through the pinned upstream actions or verified official release manifests (Flutter,
standalone Dart and Android SDK packages from Google's `repository2-3.xml`, with exact size,
digest, `package.xml` and license preparation in the same `ANDROID_HOME` layout as managed
runners). Preparation uses the embedded action runtime, so it requires no preinstalled Node SDK.

Linux and Windows ARM64 reject Flutter and Android SDK; Windows ARM64 rejects Temurin Java.
For `cargo-deny`, select a Linux, Windows or Apple Silicon macOS hosted runner. Upstream
publishes no Intel macOS binary.
For standalone Dart, use `dart-version`. On hosted runners the stable archive is verified against
its official SHA-256 before use. Managed runners verify their installed Dart executable.
Native tools such as FFmpeg require a separately qualified provider and the project's
complete acceptance tests. A language SDK or Python wrapper supplies neither.
[release-assets](actions/release-assets/action.yml) prepares explicitly declared
public archive members, checking archive and executable digests before adding PATH.
Member paths keep their exact archive spelling, including one leading `./`; the remaining
components must be nonempty and contain no `.` or `..`. Managed runners retain their SDK instead.

Private source reads use either `read-keys` deploy keys or a scoped GitHub App,
never both. The App grants contents-read access only to the explicit same-organization
repositories. Keys stay in the job's private temporary directory and are removed by completion on success,
failure or cancellation; App tokens are revoked in cleanup. The key profile preserves one identity
per repository and GitHub's pinned host keys. Connections and SSH negotiation have a 15-second
bound; encrypted keepalives detect a dead peer after three unanswered 15-second probes. A declared
`HTTPS_PROXY` (or `https_proxy`) uses a binary-safe HTTP CONNECT tunnel, with `NO_PROXY`/`no_proxy`
matching hosts or domains and optional ports. HTTP and HTTPS proxy URLs are supported. The
execution provider owns the route; the library contains no private endpoint. Proxy commands get
a command shell even when the isolated account's login shell is disabled. Merge stops receive neither credential. [check.yml](.github/workflows/check.yml) and
[recipe.yml](.github/workflows/recipe.yml) take the same inputs and optional secrets and run the
same steps, so one job can read a superproject's modules and also build and test its images with
`images: true` and keep `reports`.

## GitHub's free runners

Public projects run on GitHub's standard runners, which are free for public repositories without
a minute quota: Linux x64 and arm64, Windows and macOS. Larger runners are billed in public
repositories too, so the library never selects one. A private repository on the free plan gets $12
of hosted compute a month (2,000 Linux minutes; a Windows minute costs about 1.7 of them and a
macOS minute about 10), so private projects run on managed runners instead.

A public run is bound by the plan's limits, not by minutes. On the free plan for organizations
([limits](https://docs.github.com/en/actions/reference/limits),
[caching](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching),
[billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions), checked
13 November 2026):

| Limit | Value |
| --- | --- |
| Concurrent jobs on standard runners, per account | 20 |
| Of them on macOS | 5 |
| Time of one job | 6 hours |
| Jobs of one matrix | 256 |
| Actions cache, per repository | 10 GB; entries unused for 7 days are deleted, and above the limit the least recently used ones are evicted |
| Cache uploads, per repository | 200 a minute |
| Artifact storage of private repositories | 500 MB |

What the library does, and what a project's workflows follow:

- **Caches.** Hosted dependency caches write only on pushes, manual runs and scheduled runs on
  `dev` or `main`; other runs only read them. A cache written by a pull request belongs to its
  merge ref, only that pull request's reruns can restore it, and it can evict the shared ones.
  [hosted-cache](actions/hosted-cache/action.yml) applies the dependency cache policy.
  Hosted BuildKit caches in [image.yml](.github/workflows/image.yml) and
  [image-cache](actions/image-cache/action.yml) import with `type=gha,scope=...` and export
  only on non-PR events with
  `type=gha,mode=max,compression=zstd,compression-level=3,ignore-error=true,scope=...`.
  Pull requests only import. The export includes intermediate build layers and cache export
  failures do not fail the build. The workflow uses scope `image-<image>`; the action uses
  `recipe-<scope>` with the workflow and job as its default scope. These scopes do not
  automatically include the architecture.
- **Cache budget.** Keep the combined dependency and BuildKit caches well under the default
  10 GB repository limit (`gh cache list`). Above that limit, the least recently used entries
  leave first, and an artifact that takes minutes to rebuild, such as a compiled historical
  binary, is lost with them.
- **macOS.** A run plans its macOS jobs within five. Platform-independent work runs on Linux, and
  a macOS leg runs in the full check. A pull request runs its one macOS leg only when the change
  matches the caller's declaration of platform-specific code, as
  [A pull request's native leg](#a-pull-requests-native-leg) describes; any other pull request
  keeps its Linux-only check. A suite whose shards each pay a fixed setup cost runs as one shard
  on macOS.
- **Jobs.** Every job takes one of the 20 slots. Short jobs of one platform are merged, and a run of
  more jobs than slots queues behind itself.
- **Concurrency.** A pull request's run cancels its superseded runs. The full check of `dev`
  queues instead (`cancel-in-progress: false`), so at most one run waits behind the running one.
- **Telemetry.** [telemetry](actions/telemetry/action.yml) turns outside telemetry off; a workflow
  that does not use it sets the same switches as its environment.

## Caches

Managed execution preserves runner-owned package stores, `CARGO_HOME`, `RUSTC_WRAPPER`
and compiler-cache settings. The library reads no host settings file and installs
no second compiler-cache client.

External runners restore the dependency caches selected by the project's lockfiles.
Only successful `dev` and `main` jobs save them. Workspace crate outputs are excluded.
Exact SDK caches include the runner image and architecture; macOS Python is prepared
fresh because its framework is outside the tool cache.

The optional `artifact-registry` input, or `NDDEV_CI_ARTIFACT_REGISTRY` from the runner,
selects the tool-download source. Empty uses official upstream sources; a declared
unavailable source fails. Checksums remain mandatory. Its routes are:

- `/github-releases/sha256/<digest>/<owner>/<repository>/releases/download/<tag>/<asset>`
- `/pypi/simple/<project>/` and `/pypi-files/`
- `/osv/<UTC date>/<ecosystem>/all.zip`, the OSV vulnerability database of an ecosystem as the
  source's copy of that day
- `/grype/<UTC date>/v6/latest.json` and the archive it names, Grype's vulnerability database
  as the source's copy of that day
- `/v2/ghcr.io/aquasecurity/trivy-db` and `trivy-java-db`, Trivy's databases through the source's
  container registry route

With a declared source the dependency comparison of the merge stops and the daily dependency
scan take their vulnerability databases from the last route and never from the scanner's own
download: each first lets the scanner list the packages, then fetches the database of each
ecosystem they name. The data is at most a day old. Without a declared source the scanner
downloads the current databases itself. The daily licence report still asks its public source.

The daily package scan gives Grype and Trivy the declared source as well: Grype's database as
the source's copy of the day, `/grype/<UTC date>/v6/`, and Trivy's databases through the
source's route to their container registry, `/v2/ghcr.io/aquasecurity/`. Every repository's
scan of a day then reads one copy.

`image.yml` gives a build the same mirror, and takes its pinned Buildx binary through the first
route there. On a managed runner with that variable the build
runs on the host network, because a `RUN` step cannot reach the runner's loopback otherwise,
and the workflow passes the mirror under each package manager's own variable name:
`CARGO_SOURCE_CRATES_IO_REPLACE_WITH` with `CARGO_SOURCE_MIRROR_REGISTRY`,
`RUSTUP_DIST_SERVER`, `NPM_CONFIG_REGISTRY`, `PIP_INDEX_URL` with `PIP_TRUSTED_HOST`,
`UV_DEFAULT_INDEX`, `GOPROXY` and `PUB_HOSTED_URL`. The builder takes its base images from
the mirror's `/v2/<registry>` routes for Docker Hub, GHCR, GCR and cgr.dev, since it does not
read the Docker daemon's mirrors. A Dockerfile takes the variables it needs by
declaring them as arguments without a value, such as `ARG NPM_CONFIG_REGISTRY`. On a
GitHub-hosted runner they stay empty and each tool uses its public source, so the Dockerfile
names no runner and no address. apt needs no argument: the workflow passes the mirror as the
predefined `http_proxy`, and the mirror serves the Debian and Ubuntu archives in that form.
Any other plain-HTTP address in a `RUN` step is refused there, so such a download uses HTTPS.

`image.yml` prepares its builder with [image-builder](actions/image-builder/action.yml), which
also prepares it inside a job that builds images to test and scan them there, such as a native
recipe that builds several images, runs its own tests against them and keeps their SBOMs.
Managed jobs use the machine's Docker builder or its own BuildKit service. The runner supplies
`BUILDX_BUILDER`, a job-owned absolute `BUILDX_CONFIG` path and the Buildx CLI. The machine
owns registry mirrors, the host-network entitlement, storage and collection policy. Concurrent
jobs use the same builder cache. The image action creates no additional managed builder.
GitHub-hosted jobs provision their own builder and use public package sources.

The action exports `NDDEV_CI_IMAGE_BUILD_FLAGS`, the network and the mirror's build arguments,
so a recipe builds with `docker buildx build $NDDEV_CI_IMAGE_BUILD_FLAGS --load`. It also exports
the daily scanner database routes on managed runners. Set `images: true` on `check.yml` or
`recipe.yml` to make the builder available inside the project's recipe.

Project setup must support its execution environment. Hosted setup uses the explicit
SDK inputs and cannot require a private installer or private cache variable.

### Step receipts and unchanged-work reuse

`check.yml` and `recipe.yml` support content-addressed step receipts (`reuse-receipts`, default
`true`) so unchanged sub-checks do not repeat across identical trees, including a `dev` push whose
tree (`HEAD^{tree}`) already passed `just check` and `just test` in its pull request.

- **Input digest.** Each sub-check receipt is keyed by a SHA-256 digest of the schema version,
  `cache-epoch` (default `1`, also readable from `NDDEV_CI_CACHE_EPOCH` or `CACHE_EPOCH`), the
  Git tree SHA (`HEAD^{tree}`, covering file bytes, executable modes and submodule pins), tracked
  lockfiles and workspace manifests, the resolved `just` recipe and transitive dependency closure,
  declared SDK and probed toolchain versions, runner OS/architecture/profile and SDK lock digest
  (`NDDEV_CI_SDK_LOCK_SHA256` on managed runners; `ImageOS`/`ImageVersion` on hosted runners), and
  the pinned `nddev-ci` reusable workflow SHA.
- **Storage and trust.** Private managed runners authenticate to a local HTTP receipt gateway
  (`NDDEV_CI_RECEIPT_GATEWAY`) with a short-lived GitHub OIDC JWT (callers opt in by adding
  `id-token: write` and `actions: read` beside `contents: read`; OIDC credentials are stripped
  from project commands). A `dev` push or a later run of the same pull request can reuse a check
  from a completed, successful PR run of the pinned workflow. The signed receipt must match the
  exact Git tree and base. A cache miss, missing permission or failed GitHub lookup runs the
  check normally.
  Public repositories and checks on GitHub-hosted runners always run fresh and report a
  `no-gateway` receipt bypass.
- **Bypass and canary verification.** Reuse is bypassed unconditionally (executing fresh while
  keeping dependency and compiler caches) on release refs (`main`, tags, `release/*`), when
  required `reports` or whole-job `artifact` outputs are declared, on dirty checkouts, when the
  diff cannot be read, and whenever `.github/workflows/**`, `.github/actions/**`, `justfile` /
  `*.just`, or lockfiles and toolchain pins change. A deterministic share of eligible `dev` pushes
  (`canary-percent`, default `5`) re-executes fresh and compares against the cached green receipt,
  reporting any mismatch in the job log, summary and `nddev_ci.job.completed` telemetry record.
- **Job summaries.** Every job that reuses a receipt records the reused run link, source event,
  tree SHA and input digest in `$GITHUB_STEP_SUMMARY`, and emits `nddev_ci.receipt.*` fields in
  `nddev_ci.job.completed`.

## Checked artifacts and publication

[qualify](actions/qualify/action.yml) selects the newest full check of an exact source
commit, repository, workflow, event and branch, with a finite pending budget. An older
green result cannot replace a newer failed or malformed one. Source deployments can
use its receipt without downloading artifacts.

[checked-artifacts](actions/checked-artifacts/action.yml) consumes that receipt and
rechecks it before and after transfer. Artifact ownership, attempt freshness,
expiration, size and digest must agree. Files are bounded regular top-level entries;
package directory trees into an archive first. API and artifact transports have
separate explicit inputs, and storage redirects receive no API credentials.

Private repositories upload and download no GitHub Actions workflow artifacts: checked artifacts
(`check.yml`, `recipe.yml`, `actions/complete`, `actions/checked-artifacts`, `promote.yml`,
`release.yml`) and caller SBOMs (`security.yml` `sboms` via [oci-artifact](actions/oci-artifact/action.yml))
travel through GHCR (`ghcr.io/<owner>/<repository>/ci-artifacts`) as content-addressed OCI Image
Manifests verified by digest and exact source, run, attempt and artifact-name annotations.
Artifacts of up to 128 files keep individual per-file layers; directories over 128 files are
packed into one deterministic POSIX tar+gzip layer (`<name>.tar.gz`, annotated with
`org.nddev.ci.archive: tar+gzip`), unpacked on full directory pulls and preserved as a single
top-level archive for release and deployment consumers. Public repositories keep using GitHub
Actions workflow artifacts unchanged.

Because reusable workflows cannot elevate `GITHUB_TOKEN` beyond the calling job's ceiling, callers
declare permissions on their calling job:
- `check.yml` and `recipe.yml`: `contents: read`, plus `packages: write` when a private repository
  passes `artifact`.
- `promote.yml`: `actions: read` and `contents: read`, plus `packages: read` when a private
  repository passes `artifacts`.
- `release.yml`: `actions: read` and `contents: write`, plus `packages: read` when a private
  repository passes `artifacts`.
- `security.yml`: `contents: read`, plus `packages: read` when a private repository passes `sboms`.
- Direct calls to `actions/complete` with `artifact` or `actions/oci-artifact` (`mode: push`) in a
  private repository need `packages: write`; direct calls to `actions/checked-artifacts` or
  `actions/oci-artifact` (`mode: pull` or `verify`) need `packages: read`.

`release.yml` reuses this implementation: `main` releases the exact successful `dev`
commit, reuses its files, adds `SHA256SUMS`, and publishes a verified draft. Tags use
`v<major>.<minor>.<patch>` (or `v<major>.<minor>.<patch>-<stage>.<n>` for declared
pre-releases) and never move. Reruns reconcile the same release. `release.yml` also
outputs `prerelease` (`true` or `false`) so callers can gate stable-only publication steps.
Deployment stays with the caller.

Enable immutable releases in the repository before publishing. To require a settings check
before creating a tag, pass a repository-scoped credential with Administration read as the
`immutable-settings-token` workflow secret. If the default workflow token cannot read the
setting, publication reports a notice. Every publication verifies the published release
before reporting success.

To publish SemVer pre-releases (`alpha`, `beta`, `rc`), commit a single-line file in the
repository containing `<major>.<minor>.<patch>-<stage>` (for example `2.0.0-alpha`) and pass
its repository-relative path as `prerelease-file` to both `promote.yml` and `release.yml`.
Both workflows read that file at the exact candidate commit without a checkout. While a stage
is declared, each promoted commit raises `N` automatically (`v2.0.0-alpha.1`, `v2.0.0-alpha.2`)
and publishes an immutable GitHub pre-release (`prerelease: true`, `make_latest: "false"`).
Changing the line advances the stage (`2.0.0-beta`, `2.0.0-rc`), and emptying or deleting the
file graduates the next commit to the final stable release (`v2.0.0`, `prerelease: false`,
`make_latest: "true"`). Regressions, malformed stage files and explicit `version` overrides
while a stage is active are refused before moving `main` or creating a tag.

For software with an embedded product version, pass `release-metadata` to both
`promote.yml` and `release.yml`. It lists the top-level JSON metadata file names
from the full-check artifacts, one per line; `artifacts` names the artifacts holding
them. Each document has `schema_version: 1`, `source_commit` equal to the checked
commit and a plain numeric `version`, such as `1.2.3`. Additional platform or hash fields
are permitted. Every selected platform must agree. Missing, changed, malformed or
contradictory metadata stops promotion before moving `main`, and stops publication
before creating a tag or release. A version used by another commit is refused.
When paired with `prerelease-file`, the numeric product version must match the declared
stage base (for example metadata `2.0.0` with stage `2.0.0-alpha`) and `N` advances in Git
tags and GitHub pre-releases while the numeric build version stays fixed until final release.
Otherwise the checked product version is the release version, and an explicit `version` must
agree with it. The project's version preparation updates its source before the
full build; these actions do not edit the product manifest.

A source release without an embedded product version can leave `release-metadata`
empty. Its tag is its version: an ordinary release raises the patch, `version`
selects a newer version, and `initial-version` sets the first release when no
`minimum-version` is supplied. Set `minimum-version` in the release workflow to
declare a stable version checkpoint, such as `0.7.0`. When no tag exists or the
newest tag is below the floor, the next automatic release uses the floor. Once
reached, automatic releases resume their normal patch increments without changing
the workflow. An explicit or checked product version must meet the floor and
retains its own version. The floor cannot be combined with an active pre-release
stage, and it does not replace an existing tag on a rerun.

`registry.yml` verifies immutable release files before trusted publication. Crates
must reproduce the released package from tagged source. Public artifact attestations
use `provenance.yml`; private repositories use release verification.

## Sentry release and symbols

Use [sentry-release](actions/sentry-release/action.yml) after building the exact files
that will ship, in a caller job such as [examples/sentry.yml](examples/sentry.yml).
It runs only when enabled and `org`, `project`, `release` and `auth-token` are all set.
Otherwise it returns `skipped=true` without preparing tools or invoking the CLI.
Pass the auth token as a secret; it stays in the CLI environment. Set `url` for a
self-hosted Sentry server. Callers own event gating and token permissions.

Set `release` to the exact value the SDK reports, not necessarily a Git tag.
The default `commit-mode: auto` detects commits with `--ignore-missing`.
Use `commit` to associate an explicit repository and SHA (defaulting to the caller's
repository and SHA), `local` for local history, or `none` to skip association.
Auto and local require a checkout with the relevant Git history. All relative upload
paths and Git detection use the workspace root unless `working-directory` selects
a different directory, for example a checked-out submodule.

| Build output | Input |
| --- | --- |
| Web bundles and maps | `sourcemaps` (injects debug IDs, then uploads) |
| Rust binaries, iOS dSYMs, Android ELF | `debug-files` |
| Android R8 mappings | `proguard` (UUID properties path returned as `proguard-uuids-path`) |
| Dart obfuscation mapping and debug file | `dart-symbol-maps` (`MAPPING=DEBUG_FILE` per line) |

Paths are newline-separated. Build web sourcemaps without another uploader, and
publish the injected bundles while excluding the maps from public deployment.
For bundles that already contain debug IDs and must not be rewritten, set
`sourcemaps-no-rewrite: true` to skip injection and pass `--no-rewrite` to upload.
`dist` applies only to sourcemap uploads and should match the SDK distribution;
`sourcemaps-dist` overrides it. Dart uploads report `dart-symbol-maps-uploaded=true`
only if every requested pair succeeds.
The action creates or reuses the release, associates commits, uploads artifacts, then
finalizes. Enable `deploy: true` only after an actual deployment and supply `environment`.

The CLI comes from the managed tool cache or a verified hosted download. The registry
snapshot or hosted manifest supplies the exact version and platform SHA-256 digest,
so the [example](examples/sentry.yml) needs no caller pins. If the selected registry
does not declare `sentry-cli`, callers must supply exact pins under `sentry-cli` in
the `tool-pins` JSON map. The action verifies the executable version before uploading.
With `required: false`, failures warn instead of failing the job; unsuccessful operations
have false outputs. A failed artifact
upload prevents finalization and deployment recording. `created=false` also
covers an existing release. Outputs are listed in the action declaration.

## Job records

[job-record](actions/job-record/action.yml) ends each job with a summary and one
structured `nddev_ci.job.completed` line: source commit, workflow, result, actual
OS/architecture, duration and available compiler-cache counters under `nddev_ci.sccache.*`.
The CI/CD fields follow OpenTelemetry semantic conventions 1.45.0 RC. The numeric GitHub
check-run ID identifies the task run and its URL; the workflow job key is the ID fallback.
Deterministic trace and span IDs match the GitHub receiver's check-run-ID scheme when the
required identifiers are available. The record names the worker and repository owner separately.
Compiler-cache attribution is `per_slot` when per-slot counters are measured, `host_shared`
when a shared daemon is configured (no per-job counters), or `none` when no counters are available.
The image workflow records distinct BuildKit vertex and cached-vertex counts and summed remote
cache export seconds from the first solve's exact Buildx history, when available.
Missing, unreadable, future or stale start timestamps leave duration unknown instead of emitting
corrupt deltas, and missing measured queue time remains unknown.

`cicd.pipeline.task.run.result` is `success` for a passed job, `cancellation` for `cancelled`,
or `timeout` when the action receives `timeout` or `timed_out`. The GitHub Actions `job.status`
context supplies `success`, `failure` or `cancelled`. A failed job records `failure` for its own
commands or named reports (`project`), or when attribution is missing. It records `error` when
a library step fails (`library`), a declared runner resource fails (`runner`), or an exhausted
external service error stops the job (`upstream`). Project command stdout and stderr do not
change the failure layer, including when a project prints a network or runner error.

Failed jobs keep `nddev_ci.failure.layer` when attribution is available and always record a bounded
`nddev_ci.failure.reason` code without raw log text or secrets. For `error`, `error.type` also
carries that code. The record message and job summary use the resolved result.
The runner can
provide `NDDEV_CI_QUEUE_SECONDS` and `NDDEV_CI_TELEMETRY_FILE`. When the queue variable
is unset, the record reads the optional `queue-file` (default `runner.temp/nddev-ci-queue-seconds`);
prepare creates it only if absent, preserving a runner-supplied measurement. Malformed file values
are warned about and omitted. Hosted jobs keep the
record in the job log. The execution controller owns the SDK, device and generation
provenance added at collection. [telemetry](actions/telemetry/action.yml) disables
outside telemetry in every job.

`just times owner/repository` measures how long a repository's checks make an agent wait, from
the newest 30 completed runs of each check (`--runs`, `--workflow ci.yml`, `--branch dev`). For the
short check of pull requests and the full check of the branch it prints the median, 90th
percentile and maximum of the answer, from the event to the job named `short check` or
`full check`, of the longest wait of one job for a runner and of the longest job. It reads the
API with `GH_TOKEN` or the authenticated `gh` identity.

## Promotion

[promote.yml](.github/workflows/promote.yml) moves `main` forward to the newest `dev` commit whose
newest full check on a push passed. The move is a push, so a release workflow that runs on a push to
`main` starts once for it. A newer
commit whose check failed or still runs waits for the next promotion. It never moves `main`
backward or sideways: when `main` holds a commit `dev` lacks, it stops.

Pass optional `sha` (a full 40-character lowercase commit SHA) to pin promotion to one exact commit
on `source-branch` instead of selecting the newest qualified commit. Use it when a preceding job
validates one commit before calling `promote.yml`, so a newer commit pushed to `source-branch` in
between cannot be promoted instead. Promotion verifies that `sha` is an ancestor of (or equal to)
`source-branch` and strictly ahead of `target-branch`, runs the same workflow qualification,
`required-workflows`, `release-metadata`, `prerelease-file` and `recheck` gates on that exact
commit, and fast-forwards `target-branch` to `sha` only. If `sha` is already at or behind a
non-diverged `target-branch`, promotion ends as `current` without rewinding or advancing past it.
If `sha` is not qualified yet, promotion ends as `unchecked` without falling back to another commit.
Malformed, unreachable or non-fast-forward values fail before any branch write.

If the target advances during qualification, promotion reports `current` with an empty SHA
only when the target already contains the qualified candidate and all rechecks pass. The
protected writer makes the same no-op decision on the fetched target, or after a rejected
non-fast-forward push and a fresh ancestry check. Divergence and other push failures remain
errors; no push is forced or repeated.

Promotion, publication, `qualify`, `checked-artifacts` and `require-status` retry transient
GitHub API read failures, a dropped or timed-out connection or a 500, 502, 503 or 504 without
`Retry-After`, up to three attempts within the request's time limit. Reads of checked artifact
metadata and bytes follow the same policy. An interrupted download is discarded before the next
attempt. Draft release asset uploads also retry transient 500, 502, 503 or 504 responses and
transport errors up to three attempts after re-reading the draft release and deleting any partial
starter asset, accepting the asset directly if it already landed with the expected size and digest.
OCI artifact pushes use the same three-attempt policy for token exchange, existence checks, blob
uploads, and manifest publication. Responses with `Retry-After` or an exhausted rate limit stop
the push. After an interrupted blob upload, the next attempt checks the digest and opens a fresh
upload session only if the blob is missing. Manifest retries send the same bytes, then verify the
published tag. A permanent error fails at once, and exhausted retries report the last transport
cause or HTTP status.
Other writes are never repeated: the fast-forward push runs separately, and a rerun of publication
reconciles the tag, draft and files it already made.

GitHub's job token cannot move a branch onto commits that change workflow files, so the move
pushes with a deploy key that has write access. The caller keeps it as `PROMOTION_KEY` in an
environment, `promotion` by default, that only its `dev` branch may use, and calls the workflow
with `secrets: inherit`. The library promotes itself this way as the checks of a `dev` push pass.
The external writer and manual promotion below also work with GitHub Free private repositories.

Promotion and publication accept optional `required-workflows`, one workflow file name per line.
Every additional workflow must qualify the same exact source/branch/event with its latest attempt,
and all receipts are checked again before writes. `check-workflow` remains the artifact source.
The library itself requires its portable floor and artifact-transfer smoke alongside `ci.yml`.
After a partial rerun, a checked OCI artifact can come from an earlier attempt of the same run.
The transfer checks the completed attempts in GitHub Actions and uses the newest matching OCI
manifest. Each manifest must belong to the exact run and attempt and be as recent as that attempt.

## Merge on green

[merge-on-green.yml](.github/workflows/merge-on-green.yml) runs when the caller's check finishes.
It finds the repository's open pull request with the exact checked head and the `merge-on-green`
label, then merges it into its base once every check of that commit passes. It pushes the merge
commit with the same `PROMOTION_KEY` as promotion. The write credential must support changes to
workflow files and start the base branch's check. Label the pull request when it is opened.
Update bots can add the label themselves.

`required-checks` declares the mandatory check names, one per line. Its default is the standard
short check and its nested merge stops. A caller with other native jobs supplies its complete
mandatory set, including every required platform and the merge stops. Empty, duplicate or
self-excluded names fail. Each newest named result must succeed from the GitHub Actions
integration on the exact head; missing, pending, skipped, neutral or failed mandatory results
cannot merge. Earlier success cannot replace a newer unsuccessful result. Optional jobs may
still skip or finish neutral. Incomplete, changing or foreign check inventories fail.
Unrelated labels leave prior mandatory results intact and use a separate optional context for
ignored jobs. GitHub may display their name expressions unevaluated. The runner-selection label
still executes the real checks with their normal names; it does not take the ignored path.

```yaml
name: merge on green
on:
  workflow_run:
    workflows: [ci]
    types: [completed]
permissions: {}
jobs:
  merge:
    uses: NDDev-Technocracy-OpenNetwork/nddev-ci/.github/workflows/merge-on-green.yml@<release commit>
    secrets: inherit # zizmor: ignore[secrets-inherit]
    permissions:
      checks: read
      contents: read
      pull-requests: read
      statuses: read
```

### Private repositories on GitHub Free

Register a self-hosted runner with the repository or grant it access to an organization runner,
then use the runner's labels. Without a protected registry environment, leave `registry-commit`
empty and select exact SDK versions and preinstalled tools. Bare managed selections still
require a verified snapshot.

Use a trusted service outside the repository's workflows to merge labelled pull requests and
promote qualified commits. Keep its write credential on the service. Use the repository's
integration branch as the merge base, including `main` when it is the default. The write must
start the subsequent push workflows. For example, a deploy key can start them after a push.

`release.yml` publishes the checked release after the target moves. It uses repository-scoped
permissions and accepts repository secrets for its optional credentials. For a blue-green
deployment, the caller can use that release or the checked image digest on its project server.
Keep deployment credentials on the trusted service or use repository secrets in the deployment
workflow.

A service can call the same pull request qualifier from a trusted checkout of the pinned
library release or the release's `qualify-merge.zip`. The archive contains the command
and its runtime files under `nddev-ci/`. Its checksum is published in `SHA256SUMS`.
Run from the extracted directory with a repository-scoped read token as `GH_TOKEN`
and pass each required check as a separate argument.

```sh
node tools/qualify-merge.mjs owner/repository 42 "$head_sha" dev \
  'check / short check'
```

The tool makes read-only API calls and prints one JSON receipt. A `ready` receipt binds
the repository, SHA, pull request number and base. The service must match that identity,
re-read the pull request before writing, guard against a changed head and verify the result.

To run either writer workflow without a GitHub environment, set `environment: ''`. A trusted
caller can pass a repository-level `PROMOTION_KEY` with `secrets: inherit`. If the key is absent,
the job summary gives the manual step for a qualified candidate.

| Step | Manual action |
| --- | --- |
| Merge on green | On the pull request page, verify the current head against the checked SHA and choose **Create a merge commit**. |
| Promote a release | From a clone with write access, fetch and push the checked SHA to the target branch without forcing. Use the exact command in the run summary. The push starts the release. |

Private repositories can use standard hosted Actions runners within the organization's
included compute. Self-hosted Actions usage is outside that compute allowance.
See GitHub's documentation for [environment availability][github-environments],
[secret scopes][github-secrets], [runner labels][github-runner-labels],
[push events][github-token-events] and [Actions billing][github-actions-billing].

[github-environments]: https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments
[github-secrets]: https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets
[github-runner-labels]: https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/apply-labels
[github-token-events]: https://docs.github.com/en/actions/concepts/security/github_token#when-github_token-triggers-workflow-runs
[github-actions-billing]: https://docs.github.com/en/billing/concepts/product-billing/github-actions

## Renovate SDK inputs

The `renovate-sdk-inputs` preset tracks literal SDK versions passed to this library's
fully qualified workflow and action calls. A consumer can extend
`github>NDDev-Technocracy-OpenNetwork/nddev-ci:renovate-sdk-inputs#<release tag>`.
Renovate continues to own action/workflow pins. Expression-valued, non-scalar and
malformed inputs are not selected as literal SDK versions.

The library's own `renovate.json` has a generated manager for its relative and self
calls. Both forms come from `lib/renovate-sdk.mjs`; edit that definition and run
`just fix`. `just check` checks freshness offline. Regeneration preserves unrelated
repository settings and managers, and refuses duplicate ownership of the SDK block.
The self block has no dependency on another release of this repository.

SDK extraction expects literal YAML without anchors or aliases. Stock Renovate does
not offer an alias refusal setting for the custom JSONata manager. The library's
offline `just check` rejects YAML anchors and aliases in its workflows, actions
and examples with `tools/check-yaml-aliases.mjs`, a dependency-free lexer of YAML's
anchor and alias tokens that also reports lexical errors; actionlint and zizmor parse
the full grammar of those files. Consumers of the preset must keep
their SDK input files free of anchors and aliases as well; the preset itself
does not enforce that rule.

The required Linux check runs native Renovate qualification through its existing
isolated hosted job Docker provider. `tests/renovate-sdk-native.mjs` binds the
upstream Renovate image to its immutable OCI index, Linux amd64 manifest and
configuration. Missing registry access or a changed image refuses the check
instead of selecting another runtime.

Qualification resolves the public preset at the exact checked Git revision,
validates both generated configurations and tests literal extraction and
replacement. The container receives only public fixture/configuration files and
the hosted job's short-lived public-read token; no host credential, private
source or Docker socket is mounted.
Docker-dependent qualification stays separate from the offline `just check`.

## Developing the library

```sh
just setup   # prepare pinned source-analysis tools
just check   # offline format, syntax, workflow and security checks
just test    # runtime fixtures and native tool integrations
just verify  # the complete check
```

Runtime tests and native matrices belong on build machines. Fixtures exercise real
Git histories, loopback HTTP transport and archive bytes; native integration suites
also download pinned tools. The library calls its own actions and reusable workflows with GitHub's
self-repository syntax, `uses: $/...`, which resolves at the commit being run: a caller's one pin
selects every part of the library. Self-hosted runners need version 2.336.0 or newer for it. The
library's own top-level workflows call its reusable workflows with `./`, which resolves to the same
commit there and keeps actionlint's check of their inputs.

## Credit

Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). Please credit NDDev and link
[this repository](https://github.com/NDDev-Technocracy-OpenNetwork/nddev-ci).

## Secret policy for changes

The merge stop reads `.betterleaks.toml` or `.gitleaks.toml` from the exact base commit,
with Betterleaks taking precedence. It also reads only that base's ignore files. The change
cannot replace its own policy, add ignore fingerprints or use inline suppression comments.
No repository policy selects the scanner defaults. Environment policy overrides are excluded.

A repository policy adds to the default rules. One without an `[extend]` table, such as a
fixture allowlist alone, keeps them; one whose `[extend]` table does not set
`useDefault = true` fails before scanning, because it would scan without them.

The policy must be a bounded regular Git blob and self-contained TOML. Mutable local-file or URL
extensions fail before scanning. The policy stays in
the job's temporary directory, outside the checkout, and is removed after success or failure.
The scanner reads the original Git database from that isolated directory, so its automatic source
ignore-file discovery cannot read the proposed checkout.
Unchanged base blobs already belong to the checkout; the existing change-object fetch provides
the old blobs when a policy changes or disappears. The scan needs no token or lazy network fetch. Daily security reporting keeps its separate scan contract.
