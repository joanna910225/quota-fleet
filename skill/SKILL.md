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

1. Run the live fleet probe script (zero model tokens consumed):
   ```sh
   python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --markdown
   ```
   (Pass `--refresh-usage` to force an immediate live quota fetch, `--force-models` if a CLI/subscription just changed, or read `~/.cache/quota-fleet/fleet-state.json` for the full per-model JSON tree.)
2. Exclude any channel whose `watermark` is `INACTIVE`, `DISABLED`, `UNKNOWN_QUOTA`, or `RED_RESERVED` (and never use the deprecated standalone `command-code` / `cmd` agent harness; use `opencode2` instead).
3. Assign roles by matching **task cognitive need × live subscription cost & pool scarcity**:
   - **Primary orchestration, coding, long drafting & cross-family reviews**:
     - **Antigravity (`--agent antigravity`)**: Tracks **Gemini Models** (`gemini-4-*`) and **Claude/3P Models** (`claude-opus/sonnet-5-5`) in two independent 5h & weekly quota pools via `agy usage --json`. If one sub-pool runs low, route directly to the healthy sub-pool!
     - **OpenCode 2 · CommandCode (`--agent opencode2`)**: Native Orca structured worker connected to the CommandCode subscription (`opencode-cmd-provider`). Note: Orca's `--agent opencode2` omits `--model` at launch and reads `~/.config/opencode/opencode.jsonc`; to switch model or effort before launching a worker, run:
       ```sh
       python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --set-opencode-model "deepseek/deepseek-v4.1-flash#high" --quick --json
       ```
       (e.g. `deepseek/deepseek-v4.1-flash#high`, `deepseek/deepseek-v4-pro#high`, `Qwen/Qwen4-Max#xhigh`), then start `orca orchestration worker-start --environment local --worktree current --agent opencode2` without `--model`.
   - **Codex (`--agent codex`) Scarce-Pool Protection**: Even when Codex shows `GREEN`, treat its weekly/5h allowance as scarce. Do **not** spend Codex on routine coding, exploration, or multi-turn worker loops; reserve it strictly for concise final `Approve/Reject` tie-breakers on high-risk decisions, **or** when Codex enters `HARVEST_SOON` (`<=30m` before its 5h window resets).
4. **Show the user first and wait for `Approve`**:
   - Show the live active channels, remaining window %, and model/effort table;
   - Draw the proposed Workflow diagram (who drafts, who reviews/approves, expected quota impact) and explain why each model + effort was chosen;
   - Wait for the user's explicit approval before spawning workers.

## 2. Mid-Run Dynamic Adaptation & Circuit Breaker (Between Waves)

At the end of each orchestration wave, before dispatching the next wave:

1. Re-run `python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --refresh-usage --json`.
2. Inspect each planned channel's updated `watermark`:
   - `GREEN` / `HARVEST_SOON` / `UNMETERED`: proceed as planned (keeping Codex scarce-pool discipline).
   - `AMBER_THROTTLE` (`>= throttleWarnUsedPercent` used, or one sub-pool exhausted): step down model tier, route to the healthy sub-pool (e.g. AGY `Claude/3P` when `Gemini` is low), or restrict that channel to short-output review gates.
   - `RED_RESERVED` (`<= reserveFloorPercent` left or circuit-breaker active): **hard stop** new dispatches to that channel so the user keeps interactive chat headroom; reroute pending tasks to another `GREEN` channel and note the automatic reroute.
3. **Immediate 429 / Usage-Limit Circuit Breaker**:
   - If any worker hits an unexpected `429` or `usage limit` mid-wave, trip a temporary cooldown:
     ```sh
     python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --trip <channel_id> --trip-minutes 30 --trip-reason "429 usage limit" --quick --json
     ```
   - Clear manually via `--clear-trip <channel_id>` or the **Clear Cooldown** button in the Quota Fleet sidebar panel.

## 3. Adding or Updating Channels

- **Orca-native providers** (`codex`, `antigravity`, `opencode2`, `claude`, `cursor`, `opencode`, `kimi`, `minimax`, `grok`, `zcode`, `muse`): zero config — logging in or out automatically activates or hides the channel.
- **Custom CLI tools**: managed via `~/.config/quota-fleet/user-providers.json` (or the gear icon in the **Quota Fleet** Orca sidebar panel).
- **Per-channel toggles & reserve floor**: managed via `~/.config/quota-fleet/user-policy.json` (or the **Quota Fleet** Orca sidebar panel).
