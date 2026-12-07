#!/usr/bin/env bash
# Verify that a release tag is authorized (VERM-195): an annotated tag, signed
# with a key in .github/release-signers, pointing at the expected commit.
#
#   verify-release-tag.sh <tag> <expected-commit-sha>
#
# Run from anywhere inside the repository. It uses only git and ssh-keygen,
# which every GitHub-hosted runner has; it installs nothing.
#
# A matching tag name is not authorization: anyone, or any token, able to push
# to the repository can push a tag called vX.Y.Z. Only a signature by a listed
# key is. Changing .github/release-signers is itself a reviewed change to main.
set -euo pipefail

tag=${1:?usage: verify-release-tag.sh <tag> <expected-commit-sha>}
want=${2:?usage: verify-release-tag.sh <tag> <expected-commit-sha>}
root=$(git rev-parse --show-toplevel)
signers="$root/.github/release-signers"

[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "refused: '$tag' is not a vMAJOR.MINOR.PATCH tag"; exit 1; }
[ -s "$signers" ] || { echo "refused: no $signers"; exit 1; }

# Always take the tag object from origin: actions/checkout can leave a tag push's
# tag as a lightweight ref to the commit, which would hide the signature.
# RELEASE_TAG_LOCAL=1 checks a local tag instead (the workflow's own controls).
if [ "${RELEASE_TAG_LOCAL:-}" != 1 ]; then
  git fetch --no-tags --depth=1 --force origin "+refs/tags/$tag:refs/tags/$tag"
fi

type=$(git cat-file -t "refs/tags/$tag")
[ "$type" = tag ] || { echo "refused: $tag is a lightweight tag ($type), not a signed annotated tag"; exit 1; }

if ! out=$(git -c gpg.ssh.allowedSignersFile="$signers" verify-tag "$tag" 2>&1); then
  echo "refused: $tag is not signed by a key in .github/release-signers"
  printf '%s\n' "$out" | sed 's/^/  /'
  exit 1
fi

commit=$(git rev-parse "refs/tags/$tag^{commit}")
[ "$commit" = "$want" ] || { echo "refused: $tag points at $commit, expected $want"; exit 1; }

echo "authorized: $tag is signed by a release key and points at $commit"
printf '%s\n' "$out" | sed 's/^/  /'
