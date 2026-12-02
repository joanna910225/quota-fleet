---
name: quota-aware-orchestrator
description: >-
  Live subscription quota, model, and reasoning-effort planner for multi-step or multi-agent work.
  Activate BEFORE starting any complex multi-step task, architectural review/replan, or multi-agent
  orchestration, and between orchestration waves to adapt routing dynamically as quota windows change.
---

# Quota-Aware Orchestrator

Never hardcode static model lists or assume yesterday's subscriptions still exist. Always probe the
live fleet first, present a quota-aware workflow plan for approval before starting heavy work, and
re-check watermarks between waves.

## 1. Pre-Task Gate (Before Launching Multi-Agent / Complex Work)

1. Run the live fleet probe script:
   ```sh
   python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --markdown
   ```
   (Pass `--force-models` if the user says they just installed/updated a CLI or changed subscriptions; read `~/.cache/quota-fleet/fleet-state.json` if you need the full per-model JSON tree.)
2. Exclude any channel whose `watermark` is `INACTIVE`, `DISABLED`, `UNKNOWN_QUOTA`, or `RED_RESERVED`.
3. Assign roles by matching **task cognitive need × live subscription cost**:
   - **Top-level architecture, replanning & `Approve/Reject` gates**: Assign to active frontier models (`high` or `xhigh` effort). When a window-metered channel (such as Codex `5h Session`) is in `AMBER_THROTTLE`, keep long-output drafting on independent pools (e.g. Antigravity / Claude if active) and reserve the metered flagship strictly for concise `Approve/Reject` judgment.
   - **High-volume spec expansion, fixture matrices, boilerplate & guided revisions**: Assign to low-cost / open-source pools (such as `command-code` `deepseek/*` with `--effort high`), supervised by a strong model's `Approve/Reject` gate.
   - **Near-reset harvesting (`HARVEST_SOON`)**: When a channel's window resets within 30 minutes and still has headroom above the reserve floor, prioritize routing heavy reasoning to it before that quota expires.
4. **Show the user first and wait for `Approve`**:
   - Show the live active channels, remaining window %, and model/effort table;
   - Draw the proposed Workflow diagram (who drafts, who reviews/approves, expected quota impact) and explain why each model + effort was chosen;
   - Wait for the user's explicit approval before spawning workers.

## 2. Mid-Run Dynamic Adaptation (Between Waves)

At the end of each orchestration wave, before dispatching the next wave:

1. Re-run `python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --json`.
2. Inspect each planned channel's updated `watermark`:
   - `GREEN` / `HARVEST_SOON`: proceed as planned.
   - `AMBER_THROTTLE` (`>= throttleWarnUsedPercent` used): step down model tier (e.g. `astra` -> `sol`) or restrict that channel to short-output review gates, shifting long generation to a `GREEN` channel.
   - `RED_RESERVED` (`<= reserveFloorPercent` left): **hard stop** new dispatches to that channel so the user keeps interactive chat headroom; reroute pending tasks to another `GREEN` channel and note the automatic reroute in your status update.

Missing quota telemetry is not unlimited quota. Treat `UNKNOWN_QUOTA` or a probe error as ineligible for automatic dispatch until verified.

## 3. Adding or Updating Channels

- **Orca-native providers** (`codex`, `claude`, `antigravity`, `cursor`, `opencode`, `kimi`, `minimax`, `grok`, `zcode`): zero config — logging in or out automatically activates or hides the channel on the next probe.
- **Custom CLI tools**: managed via `~/.config/quota-fleet/user-providers.json` (or the **Quota Fleet** Orca sidebar panel's *Add Custom CLI* tab).
- **Per-channel toggles & reserve floor**: managed via `~/.config/quota-fleet/user-policy.json` (or the **Quota Fleet** Orca sidebar panel).
