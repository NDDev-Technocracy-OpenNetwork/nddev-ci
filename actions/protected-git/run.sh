#!/usr/bin/env bash
set -euo pipefail

record_reason() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'failure-reason=%s\n' "$1" >> "$GITHUB_OUTPUT"
  fi
}

case "$OPERATION" in
promote | merge) ;;
*) record_reason protected-git-failed; echo '::error::The protected Git writer requires promote or merge.'; exit 2 ;;
esac

if [ -z "$KEY" ]; then
  record_reason missing-promotion-key
  case "$OPERATION" in
  promote)
    echo "::error title=Promotion needs a trusted writer::Commit $SHA passed its checks. A trusted promoter can fast-forward $TARGET to that exact commit."
    {
      printf '### Promotion needs a trusted writer\n'
      printf 'From a clone of %s with write access, fast-forward %s to the checked commit.\n\n' "$REPOSITORY" "$TARGET"
      printf '~~~sh\ngit fetch origin %s\ngit push origin %s:refs/heads/%s\n~~~\n\n' "$SHA" "$SHA" "$TARGET"
    } >> "$GITHUB_STEP_SUMMARY"
    ;;
  merge)
    echo "::error title=Merge needs a trusted writer::Pull request #$NUMBER at $SHA passed its checks. A trusted merger can merge that exact head into $TARGET."
    {
      printf '### Merge needs a trusted writer\n\n'
      printf 'Merge [%s#%s](%s/%s/pull/%s) into %s only if the checked head is still %s. Use **Create a merge commit**.\n\n' \
        "$REPOSITORY" "$NUMBER" "$GITHUB_SERVER_URL" "$REPOSITORY" "$NUMBER" "$TARGET" "$SHA"
      printf '~~~sh\ngh pr merge %s --repo %s --merge --match-head-commit %s\n~~~\n\n' "$NUMBER" "$REPOSITORY" "$SHA"
    } >> "$GITHUB_STEP_SUMMARY"
    ;;
  esac
  if [ -n "${KEY_ENVIRONMENT:-}" ]; then
    printf 'Configure **PROMOTION_KEY** in the **%s** environment, or enroll an external trusted writer.\n' "$KEY_ENVIRONMENT"
  else
    printf 'Configure **PROMOTION_KEY** as a repository secret, or enroll an external trusted writer.\n'
  fi >> "$GITHUB_STEP_SUMMARY"
  exit 1
fi

case "$KEY" in
*"-----END OPENSSH PRIVATE KEY-----"*) ;;
*) record_reason invalid-promotion-key; echo '::error::PROMOTION_KEY holds no OpenSSH private key'; exit 1 ;;
esac

known_hosts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/github-known-hosts
folder=$(mktemp -d "$RUNNER_TEMP/nddev-ci-git.XXXXXXXX")
trap 'cd -- / && rm -rf -- "$folder"' EXIT
(umask 077 && printf '%s\n' "$KEY" > "$folder/key")
unset KEY
export GIT_SSH_COMMAND="ssh -i \"$folder/key\" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=\"$known_hosts\" -o HostKeyAlias=github.com -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=3 -p 443"

git_failure() {
  local command=$1 status=$2
  record_reason protected-git-failed
  echo "::error title=Protected git $command failed::Git $command exited with status $status during $OPERATION."
  return "$status"
}

network_git() {
  local deadline=$1 command=$2 status=0
  shift
  printf 'Starting %s git %s.\n' "$OPERATION" "$command"
  timeout --kill-after=5s "$deadline" git "$@" || status=$?
  if [ "$status" -ne 0 ]; then
    git_failure "$command" "$status"
  fi
}

fetch_push_blobs() {
  local outgoing=$1 base=$2 missing
  # Pre-push hooks such as Git LFS can inspect ordinary blobs in a partial clone.
  missing=$(git rev-list --objects --no-object-names --missing=print "$outgoing" "^$base" |
    sed -n 's/^?//p')
  [ -n "$missing" ] || return 0

  printf 'Starting %s git fetch.\n' "$OPERATION"
  if timeout --kill-after=5s 120s git fetch -q --no-tags --no-write-fetch-head --no-recurse-submodules --no-filter --stdin origin <<< "$missing"; then
    return 0
  fi

  echo 'Protected Git fetch fallback after the missing blob fetch failed.'
  network_git 600s fetch -q --refetch --no-filter origin "$SHA" "+refs/heads/$TARGET:$base"
}

git init -q "$folder/repository"
cd "$folder/repository"
git remote add origin "git@ssh.github.com:$REPOSITORY.git"

base_ref="refs/remotes/origin/$TARGET"

record_current() {
  echo "The $TARGET branch at $1 already includes qualified commit $SHA."
  printf 'state=current\n' >> "$GITHUB_OUTPUT"
}

target_contains_candidate() {
  local status=0 current
  git merge-base --is-ancestor "$SHA" "$base_ref" || status=$?
  case "$status" in
    0)
      current=$(git rev-parse --verify "$base_ref") || exit $?
      record_current "$current" || exit $?
      ;;
    1) return 1 ;;
    *) git_failure merge-base "$status"; exit "$status" ;;
  esac
}

push_promotion() {
  local status=0 ref="$SHA:refs/heads/$TARGET" result="$folder/push-result" flag
  echo 'Starting promote git push.'
  LC_ALL=C timeout --kill-after=5s 120s git push --porcelain origin "$ref" > "$result" || status=$?
  cat "$result"
  if [ "$status" -eq 0 ]; then
    if grep -Fqx $'=\t'"$ref"$'\t[up to date]' "$result"; then
      record_current "$SHA"
    else
      echo "$TARGET is at $SHA."
    fi
    return
  fi
  # Only a refusal to fast-forward can be reconciled; other push failures stay failures.
  if [ "$status" -eq 1 ]; then
    for flag in 'fetch first' 'non-fast-forward'; do
      if grep -Fqx $'!\t'"$ref"$'\t[rejected] ('"$flag"')' "$result"; then
        network_git 120s fetch -q --filter=blob:none origin "+refs/heads/$TARGET:$base_ref"
        if target_contains_candidate; then return; fi
        break
      fi
    done
  fi
  git_failure push "$status"
}

case "$OPERATION" in
promote)
  network_git 120s fetch -q --filter=blob:none origin "$SHA" "+refs/heads/$TARGET:$base_ref"
  if target_contains_candidate; then exit 0; fi
  fetch_push_blobs "$SHA" "$base_ref"
  push_promotion
  ;;
merge)
  network_git 120s fetch -q --filter=blob:none origin "+refs/heads/$TARGET:$base_ref" "$SHA"
  git checkout -q --detach "$base_ref"
  git -c user.name=nddev-ci -c user.email=nddev-ci@users.noreply.github.com -c commit.gpgsign=false \
    merge -q --no-ff --no-edit -m "Merge pull request #$NUMBER from $REPOSITORY/$HEAD_BRANCH" "$SHA"
  fetch_push_blobs HEAD "$base_ref"
  # GitHub rejects a divergent push if the target moves during the merge.
  network_git 120s push -q origin "HEAD:refs/heads/$TARGET"
  echo "Merged pull request #$NUMBER into $TARGET."
  ;;
esac
