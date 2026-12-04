#!/usr/bin/env bash
# Bumps the harness version: package.json (+ package-lock.json), the chart's version/appVersion and its default image
# tag (chart/rancher-harness/values.yaml), then prints the git commands for the release.
#
#   scripts/bump.sh            # patch: 1.0.4 → 1.0.5
#   scripts/bump.sh minor      # 1.0.4 → 1.1.0
#   scripts/bump.sh major      # 1.0.4 → 2.0.0
#   scripts/bump.sh 1.2.3      # an explicit version
set -euo pipefail

cd "$(dirname "$0")/.."
level="${1:-patch}"

# Updates package.json and package-lock.json; no git commit or tag (see below).
version="$(npm version "$level" --no-git-tag-version)"
version="${version#v}"

# The image tag the chart deploys by default (the first `tag:` of values.yaml is the harness image's).
sed -i -E "0,/^  tag: .*/s//  tag: \"$version\"/" chart/rancher-harness/values.yaml
sed -i -E "s/^version: .*/version: $version/; s/^appVersion: .*/appVersion: \"$version\"/" chart/rancher-harness/Chart.yaml

grep -q "^  tag: \"$version\"" chart/rancher-harness/values.yaml
grep -q "^appVersion: \"$version\"" chart/rancher-harness/Chart.yaml

echo "Bumped to $version"
echo "Release it with:"
echo "  git commit -am \"Bump version $version\" && git tag v$version && git push && git push origin v$version"

git add package.json package-lock.json chart/rancher-harness/values.yaml chart/rancher-harness/Chart.yaml
git commit -m "Bump version $version"
