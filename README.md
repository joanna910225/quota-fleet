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

## 主会话守护与接管（0.2.0）

在 Orca 1.4.320 或更高版本打开本机 Git 工作区，按 **⌘⇧Y → 主会话守护**。需要 Python 3.9+ 和 POSIX 文件锁。监测在 Orca 插件的后台进程中运行，不消耗模型额度。接手的新聊天会使用所选服务的额度。

### 全局默认自动守护

在 **⌘⇧Y → ⚙ → 全局默认自动守护** 打开开关。默认关闭，开启后保存到个人设置，Orca 重启后继续生效。适用于本机 Git 工作区中 Codex、Antigravity 和 OpenCode 2 的主聊天。每个会话会独立保存进度，遇到明确的额度中断时允许在原工作区新开聊天，并由备用服务读取摘要。开启前请确认相关项目允许跨服务交接。

- 每 10 秒检查一次，收到 Agent 状态事件时也会检查。已有对话正在执行或下次执行时会加入，新聊天开始执行后也会加入。只保护观察到执行中的任务，极短的请求可能在两次检查之间结束。
- 打开 **主会话守护** 查看各会话、备用模型和状态。**本次停止守护** 会暂停该会话，直至检测到它已结束。关闭全局开关停止全局自动守护，不改变手动守护，不会停止已经启动的 Agent。
- 手动守护优先。终端、远端和可识别的子任务不会自动加入。同一工作区有其他任务在运行或等待时，暂停交接。Orca 未提供 Antigravity 的具体模型时，自动守护避开两个 Antigravity 子池。手动守护可指定具体子池。
- 任务元数据保存在本机守护目录的 `auto-*.json`。检查点和补记在停止守护后仍然保留。

### 手动守护

1. 选择**一个**主会话，点击 **守护**。Antigravity 请按实际模型选择 Gemini 或 Claude。切换工作区不会改变已选会话。要换任务，先停止守护。全局守护关闭且未选择手动守护时，仅监测额度，不采集聊天记录。
2. 每 30 秒保存一次进度并推荐备用池。原会话已结束时，确认任务仍未完成，再点击 **交给备用 Agent**。接手方会在原工作区新开聊天，读取本机检查点，核对已有工作后继续。原聊天保留。终端会话仅支持检查点和可确认结束后的手动接管。
3. 无人值守时，在聊天执行期间打开 **额度中断时自动接管**。默认关闭。开启后可以跨服务交接，接手服务可读取任务摘要和工作区。敏感任务请先在面板关闭不允许的通道。自动接管最多两次，跳过降速池、剩余不足、额度未知、冷却中以及本轮已经用过的池。惜用池只有出现富余或即将重置时才可自动接管。OpenCode 2 沿用默认配置。新请求、正常结束、等待用户确认或超过 24 小时会取消本轮自动接管。
4. 只有系统最后一条错误明确指向配额、限流或余额不足，且 Orca 确认主会话已结束，才开始复核。下一次轮询复查相同错误，强制刷新额度并核对工作区，才会启动备用 Agent。聊天里提到 429、单纯额度归零、网络超时、上下文超限都不会触发。工作区存在其他运行中或等待确认的 Agent 时暂停接管。若启动回执不明确，请检查已有聊天，守护不会重发。

### 智能接管

所有受支持的主会话共用一套规则。Codex、Antigravity 的 Gemini 和 Claude/3P 两个独立池、OpenCode 2 都可以接手。守护面板会显示推荐模型、能力分、已知套餐和限制用量的窗口。自动接管启动前再查一次余量并重新排序。手动交接只会使用点选的目标。

1. 先检查登录状态、可启动模型、套餐和配额。OpenCode 2 只能按当前默认模型启动，使用 GOAT 时还要在 [GOAT 官方清单](https://commandcode.ai/docs/plans/goat) 中确认覆盖。无法确认时跳过。其余通道按客户端返回的可用模型与额度判断。Antigravity 只提供分池余量，没有报告套餐名。
2. 自动接管要求每个可见窗口都高于保留线加 10 个百分点，且没有窗口处于 `CONSERVE`。标为惜用的池还须有窗口处于 `PUSH`、`HAMMER` 或接近重置。已停用、冷却中、额度未知或本轮用过的池不参与。
3. 同一池优先选择 [Command Code 目录](https://commandcode.ai/models) 中 Intelligence 分数最高的可启动模型。跨池比较 `Intelligence × √可用量`。每个窗口的可用量为 `(剩余百分比 − 保留线) × min(Pace, 2) × 相对容量`，取同一池中的最小值。Pace 包含重置时间，未知时按 1 计算。缺分模型排在有分模型之后，均缺分时按可用量排序。
4. 各订阅没有统一的绝对剩余 Token 数，计算值只用于比较。**⌘⇧Y → ⚙ → 智能接管 → 订阅相对容量** 默认均为 1×，可按同类任务的实际可用量校准到 0.25–4×。例如某池通常能完成两倍同类任务，就设为 2×。容量倍率不会解除冷却或保留线。

### 余量告警与进度记录

默认每 3 分钟采样各窗口，也会在部分状态变化时更新。余量降至 50%、30%、20%、0% 时分级通知。前两项分别来自节流设置和保留线加 10 个百分点。最近 15 分钟内有至少 2 分钟的有效样本且用量增加时，按近期消耗速度估算耗尽时间。预计先重置的窗口不显示估算。预计不足 15 分钟会提前预警。低额度只提醒，不会打断运行中的任务或修改全局模型配置。

检查点在 **`~/.local/state/quota-fleet/recovery/`**，`watch.json` 记录当前守护任务，`<id>.json` 保存进度。每次交接沿用 `previousCheckpoint` 串起前一份记录。Orca 每次最多返回 100 条记录，插件只保存有限的需求和回复摘录、工具名与状态、Git 文件列表及补记。完整命令输出、后台进程和测试结果可能缺失。可在受保护的聊天中用下面的方式补记，插件也会通过编排技能提示 Agent 在关键步骤补记。

```sh
python3 ~/.agents/skills/quota-aware-orchestrator/scripts/recovery.py is-watched
printf '%s\n' '{"tests":"12 passed","running":"none","next":"verify UI"}' | python3 ~/.agents/skills/quota-aware-orchestrator/scripts/recovery.py note
```

插件退出时轮询暂停，重新激活后恢复。若原会话已关闭、状态不明或需要审批，自动接管会暂停。可在同一工作区手动打开聊天，请新 Agent 读取对应检查点。停止守护会保留本机记录，确认不再需要时可删除对应的 JSON 和 `.notes` 文件。检查点采用当前用户可读写的明文文件，常见凭据格式会被遮盖，仍可能包含敏感内容。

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

- **Telemetry** uses official CLI surfaces (`orca account list`, `agy usage --json`, `opencode2 auth list`, `cmd` `/usage`) under your local user account. The separate session guard stores selected conversation excerpts locally and passes a checkpoint path to the replacement agent on handoff.
- **Public model data** comes from two fixed Command Code pages for Intelligence ratings and GOAT eligibility. These requests contain no account, conversation, or workspace data. The probe refreshes the local cache daily or on forced model refresh. A failed refresh backs off for one hour and can reuse data for up to seven days.
- **Out-of-repo state**:
  - User policy & custom CLI definitions: `~/.config/quota-fleet/user-policy.json`, `~/.config/quota-fleet/user-providers.json`
  - Live state & model caches: `~/.cache/quota-fleet/`

---

## Development & Verification

```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test .
python3 -m unittest discover -s skill/scripts
npm exec --yes --package typescript -- tsc -p . --noEmit
```

## License

[MIT](LICENSE)
