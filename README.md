# Quota Fleet (`quota-fleet`)

Minimalist live AI subscription quota, model, and reasoning-effort monitor **for Orca** + shared **`quota-aware-orchestrator` global agent skill**.

## Features

1. **Zero-Token Live Quota Status Bar Pill (`fleet-pill`)**:
   - Displays real-time tightest remaining window percentages across active harnesses (e.g. `GPT 82% · AGY 95% · OC2 90%`).
   - Queries **Orca native rate limits** (`orca account list --json`), **Antigravity dual-pool quotas** (`agy usage --json` — tracking *Gemini Models* and *Claude/3P Models* 5h & weekly pools independently), and **OpenCode 2 · CommandCode plan & window quotas** (zero-token `/usage` telemetry + `opencode-cmd-provider` per-model catalog).
   - Refreshes automatically when an Orca agent finishes a turn (`agent.status.changed`) and every 3 minutes in the background.
   - Click the status bar item (or press `Cmd+Shift+Y`) to open the **Quota Fleet** sidebar panel.

2. **Ultra-Compact Sidebar Panel (Percentages + Clickable Model/Effort Rows)**:
   - **1–2 compact lines per harness**: inline window percentages & reset times with zero progress-bar bloat, plus a quick `On` orchestration switch.
   - **Single-line clickable models + single-line efforts**: click any model chip on the horizontal `models:` row to inspect its exact supported reasoning `efforts:` (`*` marks default effort) right below.
   - **Gear drawer (`⚙`)**: tucked-away watermark sliders (`Reserve Floor %`, `Amber Throttle %`, `Harvest Minutes`) and custom CLI registration.

3. **Shared `quota-aware-orchestrator` Global Skill (`skill/`)**:
   - Agents invoke `python3 skill/scripts/probe-fleet.py --quick --markdown` before planning complex tasks to route across **Antigravity** (`--agent antigravity`), **OpenCode 2 · CMD** (`--agent opencode2`, switchable via `--set-opencode-model "model#effort"`), and scarce-protected **Codex** (`--agent codex`).

## Development & Validation

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
python3 -m unittest skill/scripts/test_probe_fleet.py
npm exec --yes --package typescript -- tsc -p . --noEmit
orca plugin dev load . --json
```
