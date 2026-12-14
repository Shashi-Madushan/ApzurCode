#!/usr/bin/env bash
# Retakes every screenshot in site/src/assets/img from the real TUI. Optional arguments pick scenes, e.g. run.sh edit agents
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(cd "$(mktemp -d)" && pwd -P)
trap 'rm -rf "$work"' EXIT
python3 site/capture/capture.py "$work/raw" "$work" "$@"
bun site/capture/render.ts "$work/raw" site/src/assets/img
ls site/src/assets/img
