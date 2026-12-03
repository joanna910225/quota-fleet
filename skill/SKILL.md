---
name: quota-aware-orchestrator
description: >-
  Live subscription quota, capacity-tier, model, and reasoning-effort planner for multi-step or
  multi-agent work. Activate BEFORE starting any complex multi-step task, architectural review/replan,
  or multi-agent orchestration, and between orchestration waves to adapt routing dynamically.
---

# Quota-Aware Orchestrator

Quota Fleet is the **single source of truth** for active channels, remaining window percentages,
user-configured capacity tiers (`abundant` / `standard` / `scarce`), live models, and supported
reasoning efforts. Never hardcode static model lists or provider-specific generosity assumptions.

## 1. Pre-Task Gate (Before Launching Multi-Agent / Complex Work)

1. Run the live fleet probe script (zero model tokens consumed):
   ```sh
   python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --markdown
   ```
   (Pass `--refresh-usage` to force an immediate live quota fetch, `--force-models` if a CLI/subscription just changed, or read `~/.cache/quota-fleet/fleet-state.json` for the full JSON state.)
2. Exclude any channel whose `watermark` is `INACTIVE`, `DISABLED`, `UNKNOWN_QUOTA`, or `RED_RESERVED`.
3. Assign roles strictly by **task cognitive need × Quota Fleet `tier` × live `watermark`** (plus any technical `policyNote` printed for that channel):
   - **`ABUNDANT` (`主力` Primary Pool) + `GREEN` / `UNMETERED`**: Primary workhorse for orchestration, multi-file coding, long spec drafting, exploration, and standard cross-family reviews. (If a channel exposes dual sub-pools such as *Gemini* vs *Claude/3P*, route to whichever sub-pool has higher headroom.)
   - **`STANDARD` (`标准` Balanced Pool) + `GREEN` / `UNMETERED`**: Assign bounded implementation, targeted tasks, and routine reviews proportionally.
   - **`SCARCE` (`惜用` Protected Pool) + `GREEN`**: Low-allowance pool — do **not** spend on bulk coding, exploration, or multi-turn worker loops even when `GREEN`. Reserve strictly for concise final `Approve/Reject` tie-breakers on high-risk decisions, **except** when its watermark enters `HARVEST_SOON` (`<= nearResetMinutes` before window reset, where unused headroom would otherwise expire).
   - **OpenCode 2 (`--agent opencode2`) model/effort switching**: Orca's `--agent opencode2` reads its model from config rather than `--model`. When routing to `opencode2`, set its active model and `#effort` first via:
     ```sh
     python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --set-opencode-model "<model_id>#<effort>" --quick --json
     ```
     then launch `orca orchestration worker-start --environment local --worktree current --agent opencode2` without `--model`.
4. **Show the user first and wait for `Approve`**:
   - Show the live active channels, `tier`, remaining window %, and model/effort table;
   - Draw the proposed Workflow diagram (who drafts, who reviews/approves, expected quota impact) and explain why each model + effort was chosen based on its `tier` and `watermark`;
   - Wait for the user's explicit approval before spawning workers.

## 2. Mid-Run Dynamic Adaptation & Circuit Breaker (Between Waves)

At the end of each orchestration wave, before dispatching the next wave:

1. Re-run `python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --json`.
2. Inspect each planned channel's updated `watermark` and `tier`:
   - `GREEN` / `HARVEST_SOON` / `UNMETERED`: proceed according to its `tier`.
   - `AMBER_THROTTLE` (`>= throttleWarnUsedPercent` used, or one sub-pool exhausted): step down model tier, route to the healthy sub-pool, or restrict that channel to short-output review gates.
   - `RED_RESERVED` (`<= reserveFloorPercent` left or circuit-breaker active): **hard stop** new dispatches to that channel so the user keeps interactive chat headroom; reroute pending tasks to an `ABUNDANT` or `STANDARD` `GREEN` channel and note the reroute.
3. **Immediate 429 / Usage-Limit Circuit Breaker**:
   - If any worker hits an unexpected `429` or `usage limit` mid-wave, trip a temporary cooldown so both the Orca status bar and future probes reflect it immediately:
     ```sh
     python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --trip <channel_id> --trip-minutes 30 --trip-reason "429 usage limit" --quick --json
     ```

## 3. Managing Tiers, Channels & Policy (Single Entry Point)

- **Capacity Tiers (`[主力]` / `[标准]` / `[惜用]`)**: Click the `[主力/标准/惜用]` tag on Row 1 of any channel in the **Quota Fleet** sidebar panel (`Cmd+Shift+Y`), or run `--set-tier <channel_id>:<abundant|standard|scarce>`, to update `~/.config/quota-fleet/user-policy.json`.
- **Per-channel toggles, reserve floor & custom CLIs**: Managed via the **Quota Fleet** Orca sidebar panel (`~/.config/quota-fleet/`).
