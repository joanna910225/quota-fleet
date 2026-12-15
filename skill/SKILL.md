---
name: quota-aware-orchestrator
description: >-
  Live subscription quota, burn-pace, capacity-tier, topology, model, and reasoning-effort planner for
  multi-step or multi-agent work. Activate BEFORE starting any complex multi-step task, architectural
  review/replan, or multi-agent orchestration, and between orchestration waves to adapt dynamically.
---

# Quota-Aware Orchestrator

Quota Fleet is the **single source of truth** for active channels, remaining window percentages,
time-elapsed burn pacing (`pace` & `paceMode`), user-configured capacity tiers (`abundant` / `standard` / `scarce`),
empirical routing notes, live models, and supported reasoning efforts. Never hardcode static model lists or provider generosity.

## 1. Scope Triage & Clarify First (`Routing` + `Human-in-the-Loop`)

1. **Clarify before dispatch**: When requirements, boundaries, or success criteria are ambiguous, ask the user first — **never** fan out workers on guessed assumptions.
2. **Route by task scope (`L0 / L1 / L2`)**:
   - **L0 Direct** *(Q&A, 1–2 step edits, single-file tweaks)*: Execute directly in the current session; skip probes and approval diagrams.
   - **L1 Bounded Solo** *(moderate single-module work, zero external workers, no `SCARCE` pool)*: Silently verify `~/.cache/quota-fleet/fleet-state.json` headroom and execute with local checks.
   - **L2 Full Orchestration Gate** *(multi-worker dispatch, cross-module/architectural replan, or touching a `SCARCE` pool)*: Run Section 2 in full and wait for the user's explicit **`Approve` / `Revise` / `Reject`** decision.

## 2. Pre-Task Gate: Quota × Pace × Tier × Topology (`L2`)

1. **Probe live state (0 model tokens)**:
   ```sh
   python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --markdown
   ```
   *(Use `--refresh-usage` for uncached CLI usage, `--force-models` after CLI updates, or read `~/.cache/quota-fleet/fleet-state.json` for full JSON).* Exclude `INACTIVE`, `DISABLED`, `UNKNOWN_QUOTA`, and `RED_RESERVED`.
2. **Assign channels & effort by `Tier × Watermark × Pace`** (plus any channel `policyNote`):
   - **Capacity Tiers**:
     - **`ABUNDANT` (`主力` Primary Pool) + `GREEN` / `UNMETERED`**: Primary workhorse for orchestration, multi-file coding, long drafting, exploration, and standard cross-family reviews. *(For dual-pool providers like Antigravity's Gemini vs Claude/3P, prefer the higher-pace/higher-headroom sub-pool.)*
     - **`STANDARD` (`标准` Balanced Pool) + `GREEN` / `UNMETERED`**: Bounded implementation, targeted tasks, and routine reviews.
     - **`SCARCE` (`惜用` Protected Pool) + `GREEN`**: Reserve strictly for concise final `Approve/Reject` tie-breakers on high-risk decisions — **except** during `HARVEST_SOON` (`<= nearResetMinutes`) or late-cycle `HAMMER` (`pace >= 2.0x` with `<= 24h` to reset), where expiring surplus should be harvested before reset.
   - **Time-Elapsed Burn Pace (`pace = remainingQuotaFrac / remainingTimeFrac`)**:
     - **`HAMMER` (`>= 2.0x` / `猛用`)**: 2×+ more quota left than time left — route heavy tasks here first and upgrade effort (`high` / `xhigh` / `max`) so expiring headroom isn't wasted.
     - **`PUSH` (`1.25x–1.99x` / `充裕`)**: Ahead of clock — comfortable surplus for flagship models and `high` effort.
     - **`BALANCED` (`0.85x–1.24x`)**: On pace with clock — apply normal tier and default effort.
     - **`CONSERVE` (`< 0.85x` / `省用`)**: Burning faster than clock — step down effort by 1 notch, cap concurrency (`<= 2`), or shift to a higher-pace pool *even before* static `AMBER_THROTTLE` (`50%`) triggers.
   - **OpenCode 2 (`--agent opencode2`) config switch**: Set active model & effort before launch via `probe-fleet.py --set-opencode-model "<model_id>#<effort>" --quick --json`, then start `--agent opencode2` without `--model`.
3. **Select orchestration topology by `Task Shape × Watermark`**:
   - **`Parallelization` (Independent Subtasks / Multi-Angle Reviews)**: Cap concurrency by watermark (`GREEN`: max 3–4 parallel workers; `AMBER_THROTTLE`: max 2 or serialize). If one branch fails, retry or degrade *only* the failed branch — never re-run succeeded branches.
   - **`Prompt Chaining` (Sequential Dependent Stages)**: Hand off between waves via **on-disk structured files** (pass file paths + concise contract summaries, never pasting multi-thousand-token raw outputs into prompts). Validate each stage's artifact before starting the next.
   - **`Evaluator-Optimizer` (High-Stakes Code / Architecture)**: Pair an `ABUNDANT`/`STANDARD` generator with an independent cross-family (or `SCARCE` high-effort) `Evaluator` grading against explicit acceptance criteria (`APPROVE` / `REJECT`).
4. **Present & Wait (`Human-in-the-Loop`)**: Show the live quota/tier table, chosen topology diagram, and model/effort rationale. Wait for **`Approve`** (if the user requests changes, revise and re-confirm; if rejected, stop).

## 3. Execution Guardrails, Loop Caps & Mid-Run Adaptation

1. **Self-Check Before Review (`Reflection`)**: Generators must pass deterministic local checks (`test`, `tsc`, `lint`, `validate`) *before* invoking an independent `Evaluator` — never burn review quota on compile/test failures.
2. **Hard Iteration Cap (`Max 2 Rounds`)**: Cap `Evaluator -> Optimizer` revision loops and stage retries at **2 rounds**. If still unapproved after Round 2, **stop looping**, keep the best verified version, and escalate the remaining trade-offs to the coordinator/user.
3. **Between-Wave Re-Probe & 429 Circuit Breaker**:
   - Re-run `probe-fleet.py --quick --json` between waves: step down or shift to healthy sub-pools on `AMBER_THROTTLE`; hard-stop and reroute on `RED_RESERVED`.
   - On unexpected mid-wave `429` / `usage limit`, trip a cooldown immediately:
     ```sh
     python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --trip <channel_id> --trip-minutes 30 --trip-reason "429 usage limit" --quick --json
     ```

## 4. Single Entry Point & Routing Memory (`Memory`)

- **Tiers & Policy**: Managed in the **Quota Fleet** Orca panel (`Cmd+Shift+Y`, click `[主力/标准/惜用]` or `On/Off`) or via `--set-tier <id>:<abundant|standard|scarce>`.
- **Empirical Routing Lessons**: Only after an explicit user correction or verified model strength/failure on a task class, persist a concise 1-line lesson via `--set-note <id>:"<lesson>"` so future sessions inherit it automatically.
