# Quota Fleet (`quota-fleet`)

Live AI subscription quota, model, and reasoning-effort monitor **for Orca** + shared **`quota-aware-orchestrator` global agent skill**.

## Features

1. **Orca Status Bar Pill (`fleet-pill`)**:
   - Displays real-time remaining window percentages across channels with verified telemetry (for example, `GPT 87%`). Channels without telemetry show `?` and are excluded from orchestration rather than assumed available.
   - Automatically refreshes whenever an Orca agent finishes a turn (`agent.status.changed`), with zero polling overhead in panels.
   - Click the status bar item (or press `Cmd+Shift+Y`) to open the **Quota Fleet** sidebar panel.

2. **Expandable Models & Reasoning Efforts Sidebar Panel**:
   - Inspect live session/weekly/monthly usage bars, window reset countdowns, and reset credits.
   - Expand any channel to browse & search all live discovered models and their supported `--effort` levels (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`, etc.).
   - Toggle individual channels on/off for multi-agent orchestration, adjust watermark sliders (`Reserve Floor %`, `Amber Throttle %`, `Near-Reset Harvest Minutes`), and add custom standalone CLI channels directly in the UI.

3. **Shared `quota-aware-orchestrator` Global Skill (`skill/`)**:
   - Agents invoke `python3 skill/scripts/probe-fleet.py --quick --markdown` before planning complex tasks to build model × effort × quota workflow plans dynamically (zero hardcoded model names), and re-check watermarks between waves to throttle or reroute automatically.

## How Channels Work

- **Orca-native providers** (`codex`, `antigravity`, `claude`, `cursor`, `opencode`, `kimi`, `minimax`, `grok`, `zcode`): signing in makes a channel visible; it is eligible for orchestration only when its quota telemetry is available.
- **Standalone CLI providers** (`command-code` built-in, plus any new CLI): add via the **Channels** tab in the Orca sidebar panel (saved to `~/.config/quota-fleet/user-providers.json`) or `providers.default.json`.

## Development & Validation

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
python3 -m unittest skill/scripts/test_probe_fleet.py
npm exec --yes --package typescript -- tsc -p . --noEmit
orca plugin dev load . --json
```

## Limitations

Antigravity and standalone CLIs may not expose quota telemetry. Their remaining allowance is unknown, not unlimited; they stay excluded from automatic dispatch. Model and effort information depends on each provider's CLI/cache; configured fallback effort lists are not proof that every model supports them.

The worker refreshes after agent events and every three minutes. A full model scan can take up to 90 seconds; failed probes preserve the last data with an explicit error and exclude it from dispatch. The development plugin runs local CLI commands with your user account's permissions. User configuration and cached account state stay outside this repository.
