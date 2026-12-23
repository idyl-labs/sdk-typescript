#!/usr/bin/env bash
# Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0
#
# Only the annotation can bind the distribution. A matching commit
# message underneath a lightweight tag must have no effect.
set -euo pipefail
check=$(cd "$(dirname "$0")" && pwd)/check-release.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
git init -q -b main
git config user.name "Example"
git config user.email "release@example.org"
echo sample > manifest
line="Distribution-SHA256: $(sha256sum manifest | cut -d' ' -f1)"
git commit -q --allow-empty -m "$line"
git tag lightweight
git tag -a annotated -m "$line"
git tag -a missing -m "Release"
"$check" annotated manifest
for tag in lightweight missing; do
  if "$check" "$tag" manifest; then
    echo "Accepted $tag without a distribution annotation" >&2
    exit 1
  fi
done
echo changed >> manifest
if "$check" annotated manifest; then
  echo "Accepted a different distribution" >&2
  exit 1
fi
