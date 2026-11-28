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
render welcome docs/images/tui-welcome.svg 120 34 "azcode — startup"
render welcome docs/images/tui-logo.svg 120 34 "azcode" 6x40
render slash-menu docs/images/tui-slash-menu.svg 120 34 "azcode — slash commands"
render permission docs/images/tui-permission.svg 120 34 "azcode — permission prompt"
render conversation docs/images/tui-conversation.svg 120 34 "azcode — edit and verify"
render model-picker docs/images/tui-model-picker.svg 120 34 "azcode — model picker"
render providers docs/images/tui-providers.svg 120 34 "azcode — providers"
render aidlc-questions docs/images/tui-aidlc-questions.svg 120 34 "azcode — AI-DLC questions"
render aidlc-gate docs/images/tui-aidlc-gate.svg 120 34 "azcode — AI-DLC approval gate"
render agents-running docs/images/tui-agents-running.svg 120 34 "azcode — subagents running"
render agents-panel docs/images/tui-agents-panel.svg 120 34 "azcode — /agents panel"
render agents-detail docs/images/tui-agents-detail.svg 120 34 "azcode — subagent detail"
render narrow docs/images/tui-narrow.svg 70 28 "azcode — narrow terminal"

rm -rf "$work"
