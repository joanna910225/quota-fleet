---
name: quota-aware-orchestrator
description: >-
  Live subscription quota, burn-pace, capacity-tier, single-loop fold vs. cross-pool offload, topology,
  model, and reasoning-effort planner for multi-step or multi-agent work. Activate BEFORE starting
  any complex multi-step task, architectural review/replan, or multi-agent orchestration, and between waves.
---

# Quota-Aware Orchestrator

Quota Fleet is the **single source of truth** for active channels, remaining window percentages,
time-elapsed burn pacing (`pace` & `paceMode`), capacity tiers (`abundant` / `standard` / `scarce`),
empirical routing notes, live models, and supported reasoning efforts. Never hardcode static model lists or provider generosity.

## 1. Fold-First Triage & Clarify First (`Single Loop` + `Exceptions`)

1. **Clarify before dispatch**: When requirements, boundaries, or success criteria are ambiguous, ask the user first — **never** fan out workers on guessed assumptions.
2. **Default to a Single Loop (`Fold First`)**: Keep planning, reading, coding, and local testing in **one main agent loop** whenever steps share hot context or the current pool can finish cleanly (avoid splitting "planner -> searcher -> coder -> tester" pipelines just by role name). **Prefer stepping down `effort` or starting in a cheaper main model over hiring an expensive coordinator to supervise cheap subagents.**
3. **Only spawn external Subagents/Workers for 4 concrete exceptions**:
   - **Context Isolation**: Bulk log/codebase scans that would bloat main context; discard scratch context and return a concise summary + line pointers.
   - **True Independent Parallelism**: Self-contained, non-overlapping slices running concurrently to save wall-clock time.
   - **Cross-Pool Offloading (`Cheap / Abundant Pool`)**: Current loop sits on a **`STANDARD`** (`Antigravity Pro`) or **`SCARCE`** (`Codex`) pool, while bounded grunt work (tests, boilerplate, bulk edits) can run self-contained on an **`ABUNDANT`** (`OpenCode 2`) or **`HAMMER`** pool.
   - **Independent Cross-Family Verification**: Black-box `Evaluator` check on high-stakes changes.
4. **Scope Levels (`L0 / L1 / L2`)**:
   - **L0 Direct** *(Q&A, 1–2 step edits)*: Execute directly in this loop; skip probes and approval diagrams.
   - **L1 Bounded Solo** *(folded single-loop work, 0 external workers, no `SCARCE` pool)*: Silently verify `~/.cache/quota-fleet/fleet-state.json` headroom and execute with local checks.
   - **L2 Multi-Worker / Cross-Pool / Scarce** *(exceptions 1–4 triggering workers or touching `SCARCE`)*: Run Section 2 in full and wait for explicit **`Approve` / `Revise` / `Reject`**.

## 2. Pre-Task Gate: Quota × Pace × Tier × Topology (`L2`)

1. **Probe live state (0 model tokens)**:
   ```sh
   python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --markdown
   ```
   *(Use `--refresh-usage` for live CLI telemetry, `--force-models` after CLI updates, or read `~/.cache/quota-fleet/fleet-state.json`).* Exclude `INACTIVE`, `DISABLED`, `UNKNOWN_QUOTA`, and `RED_RESERVED`.
2. **Assign channels & effort by `Tier × Watermark × Pace`** (plus `policyNote`):
   - **Capacity Tiers**:
     - **`ABUNDANT` (`主力`) + `GREEN` / `UNMETERED`**: Primary offloading & parallel execution pool (e.g. `OpenCode 2`).
     - **`STANDARD` (`标准`) + `GREEN` / `UNMETERED`**: Bounded implementation, main interactive loop, and routine reviews (for dual-pool `Antigravity Pro`, switch sub-pool between `gemini` vs `3p` instead of fanning out heavy Carbon/Opus swarms).
     - **`SCARCE` (`惜用`) + `GREEN`**: Reserve strictly for concise final `Approve/Reject` tie-breakers — **except** during `HARVEST_SOON` (`<= nearResetMinutes`) or late-cycle `HAMMER` (`>= 2.0x` with `<= 24h` to reset).
   - **Burn Pace (`pace = remainingQuotaFrac / remainingTimeFrac`)**:
     - **`HAMMER` (`>= 2.0x` / `猛用`)**: Prioritize heavy/offloaded tasks here first and upgrade `effort` (`high`/`xhigh`/`max`) before surplus expires.
     - **`PUSH` (`1.25x–1.99x` / `充裕`)**: Comfortable surplus for flagship models and `high` effort.
     - **`BALANCED` (`0.85x–1.24x`)**: Apply normal tier and default effort.
     - **`CONSERVE` (`< 0.85x` / `省用`)**: Step down `effort` by 1 notch, cap concurrency (`<= 2`), or shift to a higher-pace pool *before* hitting `AMBER_THROTTLE` (`50%`).
   - **OpenCode 2 (`--agent opencode2`)**: Switch active model/effort via `probe-fleet.py --set-opencode-model "<model_id>#<effort>" --quick --json`, then start `--agent opencode2` without `--model`.
3. **Select topology & treat Subagents like Tools**:
   - **Subagent-as-Tool (No Full Handoff)**: Keep the main loop in charge of user communication and final synthesis; workers must return a fixed, compact result + file pointers. Merge tightly coupled, shared-context steps into one worker/loop.
   - **`Parallelization`**: Cap concurrency (`GREEN`: max 3–4; `AMBER_THROTTLE`/`CONSERVE`: max 2 or serialize). Retry *only* failed branches.
   - **`Prompt Chaining`**: Hand off via on-disk structured files (never paste raw multi-thousand-token dumps) and validate outputs before the next stage.
   - **`Evaluator-Optimizer`**: Pair an `ABUNDANT`/`STANDARD` generator with a cross-family (or `SCARCE` high-effort) `Evaluator` grading against explicit acceptance criteria.
4. **Present & Wait (`Human-in-the-Loop`)**: Show live quota/pace/tier table, chosen topology, model/effort rationale, and a **1-line `Fold Check`** (*which of the 4 exceptions prevents single-loop folding*). Wait for **`Approve`**.

## 3. Execution Guardrails, Loop Caps & Mid-Run Adaptation

1. **Self-Check Before Review (`Reflection`)**: Generators pass deterministic local checks (`test`, `tsc`, `lint`, `validate`) *before* invoking an `Evaluator`.
2. **Hard Iteration Cap (`Max 2 Rounds`)**: Cap revision loops and retries at **2 rounds**; if still failing after Round 2, stop looping, keep the best verified state, and escalate trade-offs to the user.
3. **Between-Wave Re-Probe & 429 Circuit Breaker**: Re-run `probe-fleet.py --quick --json` between waves; step down on `AMBER_THROTTLE`/`CONSERVE`, hard-stop on `RED_RESERVED`, and trip cooldown immediately on `429` (`--trip <id> --trip-minutes 30 --trip-reason "429 usage limit"`).

## 4. Single Entry Point, Hygiene & Routing Evals

- **Tiers & Policy**: Managed in **Quota Fleet** (`Cmd+Shift+Y`) or `--set-tier <id>:<abundant|standard|scarce>`.
- **Anti-Frankenprompt Memory Hygiene**: Only persist hard channel/model boundaries via `--set-note <id>:"<lesson>"` — never stack one-off patches for older models. Prune stale notes with `--set-note <id>:""` after CLI/model upgrades.
- **Decision Regression Evals**: Golden routing/fold scenarios live in `skill/evals/routing-cases.json`; check against them whenever updating this skill.
