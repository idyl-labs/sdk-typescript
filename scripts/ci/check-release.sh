#!/usr/bin/env bash
# Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0
#
# The tag commits to every file in the rehearsed package.
set -euo pipefail
tag=${1:?expected a version tag}
manifest=${2:?expected a package manifest}
expected=$(git for-each-ref --format='%(contents)' "refs/tags/$tag" | sed -n 's/^Distribution-SHA256: //p')
actual=$(sha256sum "$manifest" | cut -d' ' -f1)
if [ "$expected" != "$actual" ]; then
  echo "The release tag must name the exact distribution checked in rehearsal." >&2
  exit 1
fi
