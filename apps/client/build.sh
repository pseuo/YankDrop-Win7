#!/usr/bin/env bash
# Build the Windows 7 client. Use build-win7.sh for every supported binary.
#
# Usage:
#   ./build.sh --test    Run tests, then build the Win7 executable
#   ./build.sh --package Build and package the Win7 release ZIP
set -euo pipefail

cd "$(dirname "$0")"

exec bash build-win7.sh "$@"
