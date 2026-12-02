# Canonical image artifacts

An image job prepares the existing BuildKit provider with `images: true`.
The executor must use Docker's containerd image store; a classic image store
cannot retain the attestation index. No provider or storage reconfiguration
belongs to the producer. The producer uses the declared DOCKER_HOST unchanged;
a missing store fails with an execution-profile error, without selecting another
daemon or a classic-load fallback.

Write one complete plan using `JSON.stringify(plan, null, 2) + "\n"`:

```json
{
  "schema": 1,
  "output": "dist/images",
  "images": [
    {
      "name": "application",
      "dockerfile": "Dockerfile",
      "context": ".",
      "platform": "linux/amd64",
      "public_build_args": {}
    }
  ]
}
```

Run `node "$NDDEV_CI_IMAGES" produce PLAN.json`. The caller admits its own
public build arguments and can include their configuration digest as
`public_build_config_digest`. The producer accepts no shell fragments,
registry pushes or arbitrary Buildx flags. Prepared mirrors remain provider
inputs. Each image gets a unique job reference and exact source/run/attempt
and build-input labels.

For an image that needs an SSH identity during its build, add
`"ssh_mount": "dependency-read"` to that image. Omit it for images that
need no identity. The ID is case-sensitive and uses 1–64 ASCII letters,
digits, dots, underscores or hyphens, starting with a letter or digit.
The trusted job sets `NDDEV_CI_IMAGE_SSH_SOCKETS` to a JSON object mapping
IDs to absolute Unix agent socket paths, for example
`{"dependency-read":"/run/job/dependency-agent.sock"}`. Use a dedicated agent
with the scoped read identity and keep it alive until the build ends.
The plan supplies only the ID. The trusted job also creates a single-node
`docker-container` Buildx builder for each requested mount. After the
image-builder action runs, use `node "$NDDEV_CI_IMAGES" ssh-builder dependency-read`
to register it and get its name. Let Buildx assign the default node name. Use the job's
digest-pinned BuildKit image and the entitlements its execution profile
requires. Keep the ordinary builder selected. Use a Docker endpoint that only
trusted code can control, and keep the endpoint and Buildx configuration
fixed through job completion.

An absent socket or dedicated builder fails a fresh batch before any image
builds. An SSH-mounted image uses its dedicated worker and its local cache
for the life of the job. It skips shared cache imports and exports and
rejects the inline cache argument. An image without an SSH mount uses the
ordinary builder and cache policy. Completed replay verifies the retained
artifacts without opening an agent socket or selecting a build worker.

Use `RUN --mount=type=ssh,id=dependency-read,required=true` on the
dependency-fetch instruction, with pinned SSH host keys and locked
dependencies. For Cargo, use `CARGO_NET_GIT_FETCH_WITH_CLI=true` for that
instruction, then build from the locked dependencies offline. Keep the
agent and its key outside the context and public build arguments.

One Buildx build exports the canonical OCI archive with SLSA provenance and
SPDX SBOM. That archive alone is loaded into containerd; native Docker save
creates the additional transport. Standard tar operations verify the bounded
archive metadata and every referenced blob. The loaded object ID is the OCI
index digest. The receipt's `image_id` is its image configuration digest;
`oci_index_digest` records the separate index identity.

The batch writes `images.json` only after every image and transport is
verified. It refuses existing partial/foreign output or altered source,
inputs, receipt, archive, or job ownership. Exact completed replay verifies
the retained bytes and reuses them without rebuilding. Tests and scanners
use the receipt's `reference`; they do not rebuild or load the additional
transport as a fallback. A release keeps the named artifact through the
existing immutable publisher.

Label test containers with `org.nddev.ci.container-owner=$NDDEV_CI_IMAGE_OWNER`.
The completion action always removes that owner's containers, image
references, and registered dedicated workers and cache volumes, including
after an upload failure or cancellation. Failed production also removes
registered workers and their cache volumes. Cleanup preserves resources
owned by other jobs and the ordinary builder's cache.
Native qualification is `node --test tests/images-native.mjs` with an
already prepared BuildKit builder and containerd image store.
For SSH qualification, run `node --test tests/images-ssh-native.mjs` on a
managed Linux x64 builder with the host-network entitlement, OpenSSH and
`/dev/shm` mounted as tmpfs. Set `NDDEV_CI_IMAGE_SSH_FIXTURE_BASE` to a
digest-pinned builder image with Cargo, Git, an OpenSSH client and a Rust
linker. Set `NDDEV_CI_IMAGE_SSH_FIXTURE_BUILDKIT` to the digest-pinned BuildKit
worker image. The test creates a loopback-only Git origin, a dedicated read
identity and disposable workers. It checks the cold fetch, missing mounts,
worker separation, offline compilation, warm cache reuse and exact resource
cleanup after completion or failure. It also scans the OCI layers, image
history, provenance and captured build output for credential material.
