#!/usr/bin/env bash
# Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0
#
# Compare what consumers unpack, independent of tar and gzip metadata.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
tar -xzf "${1:?expected a packed archive}" -C "$tmp"
(
  cd "$tmp"
  test -s package/dist/computer-connection.wasm
  find package -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
)
