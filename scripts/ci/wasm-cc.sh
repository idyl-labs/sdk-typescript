#!/usr/bin/env bash
# Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0
#
# Keep ring's wasm32 code independent of other LLVM versions on the runner.
set -euo pipefail
for tool in clang-18 llvm-ar-18; do
  command -v "$tool" >/dev/null || { echo "Install $tool" >&2; exit 1; }
done
echo "CC_wasm32_unknown_unknown=$(command -v clang-18)"
echo "AR_wasm32_unknown_unknown=$(command -v llvm-ar-18)"
