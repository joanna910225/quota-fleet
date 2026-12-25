# Quota Fleet (`quota-fleet`)

**Zero-token live AI subscription quota, model, and reasoning-effort monitor for [Orca](https://stably.ai) + shared `quota-aware-orchestrator` agent skill.**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Orca Plugin API](https://img.shields.io/badge/Orca_Plugin-v2-16a34a.svg)](orca-plugin.json)

---

## Why Quota Fleet?

When orchestrating multi-agent workflows across **Codex (GPT)**, **Antigravity (Gemini + Claude 5.5)**, and **OpenCode 2 (CommandCode / DeepSeek / Qwen)**, two failure modes happen constantly:
1. **Blind quota exhaustion**: An orchestrator burns through a scarce weekly or 5-hour window (leaving zero headroom for interactive chat) or wastes expiring session quota right before a reset.
2. **Hardcoded, stale model names**: Static prompts hardcode yesterday's model IDs or unsupported `--effort` flags.

**Quota Fleet** solves both with **zero model tokens consumed**:
- **In Orca's UI**: A live status-bar pill (`GPT 63% · AGY 82% · OC2 90%`) and a compact, bar-free sidebar panel (`Cmd+Shift+Y`) showing exact remaining percentages, reset times, **time-elapsed burn pacing (`Pace`, e.g. `2.1x` / `猛用`)**, clickable single-line model lists, and per-model supported reasoning efforts.
- **In Agent Workflows**: A shared `probe-fleet.py` engine and `quota-aware-orchestrator` skill that agents run before planning complex tasks and between orchestration waves to route by **`Tier × Watermark × Pace`**, step down early on fast burn (`CONSERVE`), harvest expiring surplus (`HAMMER` / `HARVEST_SOON`), or trip 429 cooldowns automatically.

> **中文速览**：Quota Fleet 是专为 Orca 打造的 **0 Token 实时订阅额度与时间流速比（Pace）监控插件 + 多智能体动态编排技能（Skill）**。支持在状态栏与极简侧边栏（`⌘⇧Y`，无冗余进度条、单行点击模型联动显示对应 `efforts`）实时查看 **GPT (Codex)**、**Gemini / Claude (Antigravity 双独立子池)** 与 **OpenCode 2 (CommandCode GOAT 订阅)** 的剩余百分比、重置时间与 **时间流速比（`Pace = 剩余额度占比 / 剩余时间占比`：`猛用` / `充裕` / `省用`）**，并让协调器 Agent 在派活前按实时余量、流速与惜用分级自动选型。

---

## Minimalist UI Preview

**Status Bar Pill (`fleet-pill`)**:
```text
⚡ GPT 63% · AGY 82% · OC2 90%
```

**Sidebar Panel (`Cmd+Shift+Y` / `Ctrl+Shift+Y`)** — *bar-free 1–2 line percentages + inline burn pace + clickable models & dynamic efforts*:
```text
Quota Fleet  9s ago                                      ↻   🔍   ⚙
┌──────────────────────────────────────────────────────────────────┐
│ GPT · Codex  [惜用] team · ×2                            On [●] │
│ 5h 97% (3:07 PM) · Wk 82% (Wed) · 1.0x                          │
│ models: [gpt-6-astra] · gpt-6.2-sol · gpt-6.2-astra             │
│ efforts: low* · medium · high · xhigh · max · ultra             │
└──────────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────┐
│ Gemini · Antigravity  [主力] 1.5.22                      On [●] │
│ Gem: 5h 92% (15:05) · Wk 98% (Dec 22) · 1.0x                    │
│ 3P:  5h 92% (15:30) · Wk 96% (Dec 22) · 1.0x                    │
│ models: [g4-neon] · g4-carbon · g4-hydrogen  ▸1/2               │
│ efforts: low · medium · high* · xhigh                           │
└──────────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────────┐
│ OpenCode 2 · CMD  [主力] GOAT · +$4.65  [猛用]           On [●] │
│ 5h 100% (4h53m) · Wk 97% (3d) · Mo 99% (27d) · 2.1x             │
│ models: [ds-v4.1-flash] · Qwen3.8-Flash · Qwen3.8-Omni  ▸1/18   │
│ efforts: low · high* · max                                      │
└──────────────────────────────────────────────────────────────────┘
```
- Click `[主力]` / `[标准]` / `[惜用]` on Row 1 to cycle a channel's **Capacity Tier** (`abundant` / `standard` / `scarce`) — Quota Fleet serves as the single source of truth so all orchestrator agents automatically adapt without hardcoding channel generosity in prompts.
- Click any inline model name to inspect its exact supported `efforts:` (`*` marks the default effort); click `▸1/N` to cycle pages when a provider exposes many models.
- Click `⚙` to adjust watermark sliders (`Reserve Floor %`, `Amber Throttle %`, `Harvest Window`) or register custom standalone CLIs.

---

## Supported Channels & Zero-Token Telemetry

| Channel | Orca Harness | Zero-Token Quota Source | Model & Effort Discovery | Default Routing Role |
| :--- | :--- | :--- | :--- | :--- |
| **GPT · Codex** (`codex`) | `--agent codex` | `orca account list --json` (`5h`, `Weekly`, reset credits) | `~/.codex/models_cache.json` | **Scarce Judge Pool**: Protected for concise `Approve/Reject` tie-breakers or `HARVEST_SOON` (`<=30m` to reset) |
| **Gemini · Antigravity** (`antigravity`) | `--agent antigravity` | `agy usage --json` (**Dual independent pools**: *Gemini* vs *Claude/3P* 5h & weekly) | `agy models` (tab-delimited family aggregation) | **Standard Balanced Pool**: Interactive work, bounded edits & cross-family `Claude/3P` reviews (avoid heavy parallel fan-out; offload bulk work to `OpenCode 2`) |
| **OpenCode 2 · CMD** (`opencode2`) | `--agent opencode2` | Non-interactive PTY `/usage` (`GOAT/Pro Monthly`, `5h`, `Weekly`, `Extra Credits`, 2m cache) | `opencode-cmd-provider` catalog (`models.json` per-model efforts & costs) | **Abundant Primary & Offload Pool**: Bulk coding, long context, tests & parallel execution (`deepseek-v4.1-flash#max`, `deepseek-v4-pro#high`, `Qwen4-Max#xhigh`) |
| **Other Native Providers** (`claude`, `opencode`, `kimi`, `minimax`, `grok`, `zcode`, `muse`) | Native Orca agents | `orca account list --json` | Provider config / fallback efforts | Auto-activated upon sign-in; hidden under *Signed Out* when inactive |
| **Custom Standalone CLIs** | User CLI | Optional; runs as `UNMETERED` (`✓`) when enabled by toggle | Custom `listModelsCmd` | User-defined via `⚙ -> Add Custom CLI` |

---

## Architecture & Watermark Routing

```mermaid
flowchart LR
  subgraph Probes["Zero-Token Local Probes"]
    O["orca account list --json"]
    A["agy usage --json & agy models"]
    C["opencode2 auth + cmd /usage + models.json"]
  end

  Probes --> P["skill/scripts/probe-fleet.py"]
  U["~/.config/quota-fleet/user-policy.json"] --> P
  P --> S["~/.cache/quota-fleet/fleet-state.json"]

  S --> W["Orca Plugin Worker & Panel (Cmd+Shift+Y)"]
  S --> K["Global Agent Skill (quota-aware-orchestrator)"]

  K --> G1["GREEN / UNMETERED: Normal role routing"]
  K --> G2["HARVEST_SOON (<=30m): Prioritize expiring headroom"]
  K --> G3["AMBER_THROTTLE: Healthy sub-pool or Judge-only"]
  K --> G4["RED_RESERVED / Cooldown: Hard stop & reroute"]
```

### Watermark States & Time-Elapsed Burn Pacing (`Pace`)

#### Watermark States (Volume Guards)
- **`GREEN`**: Remaining quota is comfortably above warning thresholds (or high usage late in the cycle is ahead of clock in `PUSH` / `HAMMER` pace).
- **`HARVEST_SOON`**: Window resets within `nearResetMinutes` (default `30m`) and still has usable headroom above the reserve floor — prioritize heavy reasoning before it expires.
- **`AMBER_THROTTLE`**: Usage reached `throttleWarnUsedPercent` (default `50%` used) without surplus time pace, **or** one sub-pool of a multi-pool provider (e.g. Antigravity *Gemini*) hit reserve while another sub-pool (*Claude/3P*) remains healthy.
- **`RED_RESERVED`**: Usage hit `100 - reserveFloorPercent` (default `20%` left untouched for interactive chat) across all pools, or a 429 circuit-breaker cooldown (`--trip`) is active. Excluded from automatic dispatch.
- **`UNKNOWN_QUOTA`**: A metered channel's telemetry probe failed or timed out. Conservatively excluded from automatic dispatch until refreshed.
- **`UNMETERED`**: An authenticated custom CLI without a `%` telemetry endpoint, explicitly enabled by the user's channel toggle.

#### Burn Pacing (`Pace = remainingQuotaFrac / remainingTimeFrac`)
Inspired by QuotaMax's time-elapsed burn pacing, every quota window and sub-pool computes how its remaining quota compares against remaining clock time before reset (with short `5h` windows acting as a rate-limit brake over sustained `Weekly` / `Monthly` budgets):
- **`HAMMER` (`>= 2.0x` · `猛用`)**: Remaining quota fraction is **2×+** remaining time fraction (e.g. `97%` Weekly left with `3d` to reset = `2.1x`, or `45%` left on Day 6 = `3.1x`). Prioritize heavy workloads and `high`/`xhigh`/`max` effort before surplus expires.
- **`PUSH` (`1.25x–1.99x` · `充裕`)**: Ahead of clock — comfortable surplus headroom for flagship models and `high` effort.
- **`BALANCED` (`0.85x–1.24x`)**: Tracking the clock sustainably (quiet inline ratio `· 1.0x`, no header badge).
- **`CONSERVE` (`< 0.85x` · `省用`)**: Burning faster than the clock (e.g. `35%` of a `5h` window burned in the first `20m` = `0.7x`). Surfaces an early warning badge and steps down effort/concurrency even before static `50%` usage is reached.

### Design Principles: Single-Loop First × Cross-Pool Offloading

Inspired by Anthropic's guidance on folding unnecessary subagents into the main agent loop — adapted for **multi-subscription pooled quotas**:
1. **Default to a Single Loop**: Keep tightly coupled planning, editing, and test verification inside one context window (prefer stepping down `effort` or starting in a cheaper main model rather than paying coordinator + handoff overhead).
2. **Spawn Subagents Only for 4 Concrete Reasons**:
   - **Context Isolation**: Discardable log/repo scans returning a compact summary.
   - **True Parallelism**: Non-overlapping modules executing concurrently.
   - **Cross-Pool Offloading**: Offload self-contained bulk work from a `STANDARD` (`Antigravity Pro`) or `SCARCE` (`Codex`) loop to an `ABUNDANT` / `HAMMER` pool (`OpenCode 2`).
   - **Cross-Family Verification**: Independent black-box `Evaluator` review (`<= 2` rounds).
3. **Progressive Disclosure & Lean Tooling**: One CLI entrypoint (`probe-fleet.py`) instead of dozens of fine-grained tools, a <80-line `SKILL.md` loaded on demand, and Golden routing evals in [`skill/evals/routing-cases.json`](skill/evals/routing-cases.json) to prevent prompt/policy regressions.

---

## Installation

### 1. Install the Orca Plugin

**Option A — Install directly from GitHub:**
```sh
orca plugin install joanna910225/quota-fleet
```
*(Because Quota Fleet runs a local background worker to execute CLI probes, Orca will print a permission summary and an `--approve <fingerprint>` command on first install — re-run that command to approve and start the plugin.)*

**Option B — Local clone for development:**
```sh
git clone https://github.com/joanna910225/quota-fleet.git
cd quota-fleet
orca plugin dev load .
```

Press **`Cmd+Shift+Y`** (macOS) or **`Ctrl+Shift+Y`** (Windows/Linux), or click the ⚡ status-bar pill, to open the panel.

### 2. Enable the Global `quota-aware-orchestrator` Skill

Link `skill/` into your agent skill directories so **Codex**, **Claude Code**, **Antigravity**, and **OpenCode** share the exact same live probe engine and policy sliders:

```sh
mkdir -p ~/.agents/skills ~/.gemini/config/skills ~/.claude/skills ~/.codex/skills
ln -sfn "$(pwd)/skill" ~/.agents/skills/quota-aware-orchestrator
ln -sfn ~/.agents/skills/quota-aware-orchestrator ~/.gemini/config/skills/quota-aware-orchestrator
ln -sfn ~/.agents/skills/quota-aware-orchestrator ~/.claude/skills/quota-aware-orchestrator
ln -sfn ~/.agents/skills/quota-aware-orchestrator ~/.codex/skills/quota-aware-orchestrator
```

*(Optional)* Add the Pre-Task Gate rule to `~/.gemini/config/GEMINI.md`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`, or `~/.claude/CLAUDE.md` (keep global rules minimal; let `SKILL.md` load on demand):

```markdown
## Pre-Task Quota-Aware Workflow Gate
- Default to folding work into the current single loop (step down `effort` or use a cheaper pool directly before spawning workers); for L0 trivial edits or Q&A, execute directly. Only spawn subagents/workers for context isolation, true independent parallelism, cross-pool offloading to `ABUNDANT` / `HAMMER` pools, or cross-family `Evaluator` review — in those L2 cases (or before touching `SCARCE` pools), read `~/.agents/skills/quota-aware-orchestrator/SKILL.md` first and clarify ambiguous requirements.
- Never rely on hardcoded model lists or static generosity assumptions: run `python3 ~/.agents/skills/quota-aware-orchestrator/scripts/probe-fleet.py --quick --markdown` to inspect live channels, capacity tiers (`ABUNDANT` / `STANDARD` / `SCARCE`), remaining quotas, burn `Pace`, latest models, and efforts; include a 1-line `Fold Check`, pick the matching topology (`Parallelization` / `Prompt Chaining` / `Evaluator-Optimizer`, max 2 rounds), and wait for explicit `Approve` before launching workers.
- Between orchestration waves, re-run `probe-fleet.py --quick --json` and dynamically throttle or reroute tasks when a channel enters `CONSERVE`, `AMBER_THROTTLE`, or `RED_RESERVED`.
```

### 3. Invoking Across Agents

Once linked, any complex task triggers the Pre-Task Gate automatically, or you can invoke it explicitly:
- **Codex**: `$quota-aware-orchestrator <task>`
- **Claude Code**: `/quota-aware-orchestrator <task>`
- **OpenCode 2 / Antigravity**: Ask in natural language (`"Plan with quota-aware-orchestrator..."`)

---

## CLI Reference (`probe-fleet.py`)

Requires Python 3.9+ (standard library only, zero `pip` dependencies):

```sh
# Fast pre-task Markdown table (uses 30m model cache + 2m PTY usage cache)
python3 skill/scripts/probe-fleet.py --quick --markdown

# Force immediate live refresh of all CLI usage windows (JSON output)
python3 skill/scripts/probe-fleet.py --refresh-usage --json

# Force re-scanning all CLI model catalogs
python3 skill/scripts/probe-fleet.py --force-models --markdown

# Set a channel's capacity tier (`abundant`, `standard`, or `scarce`)
python3 skill/scripts/probe-fleet.py --set-tier codex:scarce --quick --json

# Persist a concise empirical routing lesson for future sessions (empty string clears)
python3 skill/scripts/probe-fleet.py --set-note 'opencode2:Use #high for multi-file refactors' --quick --json

# Hot-switch OpenCode 2's active model + reasoning effort (~/.config/opencode/opencode.jsonc + reload)
python3 skill/scripts/probe-fleet.py --set-opencode-model "deepseek/deepseek-v4-pro#high" --quick --json

# Trip or clear a temporary 429 rate-limit circuit breaker
python3 skill/scripts/probe-fleet.py --trip opencode2 --trip-minutes 30 --trip-reason "429 usage limit" --quick --json
python3 skill/scripts/probe-fleet.py --clear-trip opencode2 --quick --json
```

---

## Privacy & Configuration

- **Zero secret harvesting**: Quota Fleet invokes official CLI surfaces (`orca account list`, `agy usage --json`, `opencode2 auth list`, `cmd` `/usage`) under your local user account and never reads, logs, or transmits API keys or tokens.
- **Out-of-repo state**:
  - User policy & custom CLI definitions: `~/.config/quota-fleet/user-policy.json`, `~/.config/quota-fleet/user-providers.json`
  - Live state & model caches: `~/.cache/quota-fleet/`

---

## Development & Verification

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test .
python3 -m unittest skill/scripts/test_probe_fleet.py
npm exec --yes --package typescript -- tsc -p . --noEmit
```

## License

[MIT](LICENSE)
