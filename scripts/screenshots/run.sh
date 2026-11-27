#!/usr/bin/env bash
# Drives the real TUI against a scripted local provider and writes SVG screenshots to docs/images.
set -euo pipefail
cd "$(dirname "$0")/../.."

work=/tmp/apzur-demo
rm -rf "$work"
mkdir -p "$work"
raw="$work/raw"
python3 scripts/screenshots/capture.py "$raw" "$work"

render() { bun scripts/screenshots/render.ts "$raw/$1.ansi" "$2" "$3" "$4" "$5" "${6:-}"; }
render welcome docs/images/tui-welcome.svg 120 34 "apzur — startup"
render welcome docs/images/tui-logo.svg 120 34 "apzur" 6x40
render slash-menu docs/images/tui-slash-menu.svg 120 34 "apzur — slash commands"
render permission docs/images/tui-permission.svg 120 34 "apzur — permission prompt"
render conversation docs/images/tui-conversation.svg 120 34 "apzur — edit and verify"
render model-picker docs/images/tui-model-picker.svg 120 34 "apzur — model picker"
render providers docs/images/tui-providers.svg 120 34 "apzur — providers"
render narrow docs/images/tui-narrow.svg 70 28 "apzur — narrow terminal"

rm -rf "$work"
