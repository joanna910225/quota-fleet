#!/usr/bin/env python3
"""
Live AI provider quota, model & reasoning-effort discovery engine.
Shared by:
  1. The `quota-aware-orchestrator` global agent skill
  2. The `quota-fleet` Orca status-bar & sidebar plugin

Zero external Python dependencies (stdlib only).
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import time
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
CONFIG_DIR = pathlib.Path.home() / ".config" / "quota-fleet"
CACHE_DIR = pathlib.Path.home() / ".cache" / "quota-fleet"
STATE_FILE = CACHE_DIR / "fleet-state.json"
MODELS_CACHE_FILE = CACHE_DIR / "cli-models-cache.json"
USER_POLICY_FILE = CONFIG_DIR / "user-policy.json"
USER_PROVIDERS_FILE = CONFIG_DIR / "user-providers.json"

ANSI_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def strip_term_control(raw: str) -> str:
    return ANSI_RE.sub("", raw).replace("\r", "\n")
MODEL_CACHE_TTL_SEC = 1800  # 30 minutes for slow network model lists


def build_extended_env() -> dict[str, str]:
    extra_dirs = [
        str(pathlib.Path.home() / ".local" / "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ]
    cur_path = os.environ.get("PATH", "")
    seen: list[str] = []
    for p in [*extra_dirs, *cur_path.split(os.pathsep)]:
        if p and p not in seen:
            seen.append(p)
    return {**os.environ, "PATH": os.pathsep.join(seen), "NO_COLOR": "1"}


def find_bin(name: str) -> str | None:
    return shutil.which(name, path=build_extended_env()["PATH"])


def resolve_orca_bin() -> str:
    env_cmd = os.environ.get("ORCA_CLI_COMMAND")
    if env_cmd and pathlib.Path(env_cmd).exists():
        return env_cmd
    mac_orca = pathlib.Path("/Applications/Orca.app/Contents/Resources/bin/orca")
    if mac_orca.exists():
        return str(mac_orca)
    found = find_bin("orca")
    return found or "orca"


def run_cmd(argv: list[str], timeout: float = 15.0) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=build_extended_env(),
        )
        return proc.returncode, proc.stdout, proc.stderr
    except Exception as exc:
        return 1, "", str(exc)


def load_json(path: pathlib.Path, fallback: Any) -> Any:
    try:
        if path.exists():
            return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        pass
    return fallback


def as_int(value: Any, fallback: int, minimum: int, maximum: int) -> int:
    try:
        return max(minimum, min(maximum, int(value)))
    except (TypeError, ValueError, OverflowError):
        return fallback


def parse_json_object(raw: str) -> dict[str, Any]:
    try:
        value = json.loads(raw)
        return value if isinstance(value, dict) else {}
    except json.JSONDecodeError:
        return {}


def atomic_write_json(path: pathlib.Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def load_merged_policy() -> dict[str, Any]:
    base = load_json(REPO_ROOT / "policy.default.json", {})
    override = load_json(USER_POLICY_FILE, {})
    merged = {
        "version": 1,
        "reserveFloorPercent": as_int(override.get("reserveFloorPercent", base.get("reserveFloorPercent", 20)), 20, 5, 60),
        "throttleWarnUsedPercent": as_int(override.get("throttleWarnUsedPercent", base.get("throttleWarnUsedPercent", 50)), 50, 20, 90),
        "nearResetMinutes": as_int(override.get("nearResetMinutes", base.get("nearResetMinutes", 30)), 30, 5, 120),
        "disabledProviders": list(override.get("disabledProviders", base.get("disabledProviders", []))),
        "notes": {**(base.get("notes") or {}), **(override.get("notes") or {})},
    }
    return merged


def load_merged_providers() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    base = load_json(REPO_ROOT / "providers.default.json", {})
    user_custom = load_json(USER_PROVIDERS_FILE, {"customCliProviders": []})
    orca_native = list(base.get("orcaNativeProviders") or [])
    by_id: dict[str, dict[str, Any]] = {}
    for item in base.get("customCliProviders") or []:
        if isinstance(item, dict) and item.get("id"):
            by_id[item["id"]] = item
    for item in user_custom.get("customCliProviders") or []:
        if isinstance(item, dict) and item.get("id"):
            by_id[item["id"]] = {**by_id.get(item["id"], {}), **item}
    return orca_native, list(by_id.values())


def parse_codex_models() -> tuple[str | None, list[dict[str, Any]]]:
    default_model: str | None = None
    cfg_toml = pathlib.Path.home() / ".codex" / "config.toml"
    if cfg_toml.exists():
        for line in cfg_toml.read_text(encoding="utf-8", errors="ignore").splitlines():
            m = re.match(r'^\s*model\s*=\s*"([^"]+)"', line)
            if m:
                default_model = m.group(1)
                break

    cache_file = pathlib.Path.home() / ".codex" / "models_cache.json"
    raw = load_json(cache_file, {})
    items = raw.get("models", []) if isinstance(raw, dict) else []
    models: list[dict[str, Any]] = []
    for m in items:
        if not isinstance(m, dict) or m.get("visibility") != "list":
            continue
        slug = m.get("slug") or m.get("id")
        if not slug:
            continue
        levels = m.get("supported_reasoning_levels") or []
        efforts = [lv.get("effort") for lv in levels if isinstance(lv, dict) and lv.get("effort")]
        models.append(
            {
                "id": slug,
                "group": "OpenAI Codex",
                "description": (m.get("description") or "").strip(),
                "defaultEffort": m.get("default_reasoning_level") or "medium",
                "efforts": efforts or ["low", "medium", "high", "xhigh", "max"],
                "recommended": slug in ("gpt-6.2-astra", "gpt-6.2-sol"),
            }
        )
    return default_model, models


def parse_agy_models(cli_cache: dict[str, Any], force: bool) -> list[dict[str, Any]]:
    now = time.time()
    cached = cli_cache.get("antigravity")
    if not force and isinstance(cached, dict) and now - cached.get("ts", 0) < MODEL_CACHE_TTL_SEC:
        return cached.get("models", [])

    agy_bin = find_bin("agy") or str(pathlib.Path.home() / ".local" / "bin" / "agy")
    if not pathlib.Path(agy_bin).exists():
        return cached.get("models", []) if isinstance(cached, dict) else []

    code, out, err = run_cmd([agy_bin, "models"], timeout=15.0)
    text = strip_term_control(out + "\n" + err)
    if code != 0 and not text.strip():
        return cached.get("models", []) if isinstance(cached, dict) else []

    families: dict[str, dict[str, Any]] = {}
    for line in text.splitlines():
        line = line.strip()
        m = re.match(r"^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$", line)
        if not m:
            continue
        mid, label = m.group(1), m.group(2).strip()
        eff_match = re.match(r"^(.+)-(low|medium|high|xhigh|max)$", mid)
        if eff_match:
            base_id, eff = eff_match.group(1), eff_match.group(2)
            entry = families.setdefault(
                base_id,
                {
                    "id": base_id,
                    "group": "Antigravity",
                    "description": re.sub(r"\s*\([^)]+\)\s*$", "", label),
                    "defaultEffort": "high",
                    "efforts": [],
                    "variants": [],
                    "recommended": base_id in ("gemini-4-carbon", "gemini-4-neon"),
                },
            )
            if eff not in entry["efforts"]:
                entry["efforts"].append(eff)
            entry["variants"].append(mid)
        else:
            families[mid] = {
                "id": mid,
                "group": "Antigravity",
                "description": label,
                "defaultEffort": "default",
                "efforts": ["default"],
                "variants": [mid],
                "recommended": False,
            }

    result = list(families.values())
    if result:
        cli_cache["antigravity"] = {"ts": now, "models": result}
    return result


def parse_custom_cli_models(
    spec: dict[str, Any], cli_cache: dict[str, Any], force: bool
) -> tuple[str | None, list[dict[str, Any]]]:
    pid = spec["id"]
    default_model: str | None = None
    def_cmd = spec.get("defaultModelCmd")
    if isinstance(def_cmd, list) and def_cmd:
        c, out, _ = run_cmd(def_cmd, timeout=6.0)
        if c == 0 and out.strip():
            cleaned = strip_term_control(out).strip().splitlines()[-1].strip().strip('"')
            if cleaned and " " not in cleaned:
                default_model = cleaned

    now = time.time()
    cached = cli_cache.get(pid)
    if not force and isinstance(cached, dict) and now - cached.get("ts", 0) < MODEL_CACHE_TTL_SEC:
        return default_model or cached.get("defaultModel"), cached.get("models", [])

    list_cmd = spec.get("listModelsCmd")
    if not isinstance(list_cmd, list) or not list_cmd:
        return default_model, []

    code, out, err = run_cmd(list_cmd, timeout=12.0)
    text = strip_term_control(out if out.strip() else err)
    if code != 0 and not text.strip():
        return default_model, (cached.get("models", []) if isinstance(cached, dict) else [])

    efforts = list(spec.get("efforts") or ["default"])
    preferred_prefixes = tuple(spec.get("preferredPrefixes") or [])
    current_group = "General"
    models: list[dict[str, Any]] = []
    skip_headers = {"Available models", "Pass the full id", "Docs:", "Decision models"}

    for raw_line in text.splitlines():
        s = raw_line.strip()
        if not s or any(s.startswith(h) for h in skip_headers) or s.startswith("cmd --model"):
            continue
        m = re.match(r"^([a-zA-Z0-9][a-zA-Z0-9._:/-]+)\s{2,}(.+)$", s)
        if m:
            mid, desc = m.group(1), m.group(2).strip()
            is_pref = (not preferred_prefixes) or mid.startswith(preferred_prefixes) or mid.endswith(":free")
            models.append(
                {
                    "id": mid,
                    "group": current_group,
                    "description": desc,
                    "defaultEffort": "high" if "high" in efforts else efforts[0],
                    "efforts": efforts,
                    "recommended": bool(mid == default_model or (is_pref and ("deepseek-v4" in mid or ":free" in mid))),
                    "lowCostPool": is_pref,
                }
            )
        elif len(s) < 28 and " " not in s or s in ("Open Source", "Stealth", "Anthropic", "OpenAI", "Google", "Meta", "xAI", "Sakana", "Amazon"):
            current_group = s

    if models:
        cli_cache[pid] = {"ts": now, "defaultModel": default_model, "models": models}
    return default_model, models


def extract_windows(rl_entry: dict[str, Any] | None, now_ms: int) -> list[dict[str, Any]]:
    if not isinstance(rl_entry, dict):
        return []
    windows: list[dict[str, Any]] = []
    for key, label in (("session", "5h Session"), ("weekly", "Weekly"), ("monthly", "Monthly")):
        w = rl_entry.get(key)
        if not isinstance(w, dict) or w.get("usedPercent") is None:
            continue
        try:
            used = max(0, min(100, int(round(float(w["usedPercent"])))))
        except (TypeError, ValueError, OverflowError):
            continue
        resets_at = w.get("resetsAt")
        mins_left = int(max(0, (int(resets_at) - now_ms) // 60000)) if isinstance(resets_at, (int, float)) else None
        windows.append(
            {
                "key": key,
                "label": label,
                "usedPercent": used,
                "remainingPercent": max(0, 100 - used),
                "resetsAtMs": int(resets_at) if isinstance(resets_at, (int, float)) else None,
                "resetDescription": w.get("resetDescription") or "",
                "minutesUntilReset": mins_left,
            }
        )
    return windows


def compute_watermark(
    authenticated: bool,
    enabled: bool,
    windows: list[dict[str, Any]],
    policy: dict[str, Any],
) -> tuple[str, str]:
    if not authenticated:
        return "INACTIVE", "Not signed in or credentials unavailable."
    if not enabled:
        return "DISABLED", "Paused by user policy toggle; excluded from orchestration."
    if not windows:
        return "UNKNOWN_QUOTA", "Quota telemetry is unavailable; excluded from orchestration until verified."

    reserve_floor = as_int(policy.get("reserveFloorPercent"), 20, 5, 60)
    warn_used = as_int(policy.get("throttleWarnUsedPercent"), 50, 20, 90)
    near_reset_min = as_int(policy.get("nearResetMinutes"), 30, 5, 120)
    max_used_allowed = max(5, 100 - reserve_floor)

    primary = windows[0]
    worst_used = max(w["usedPercent"] for w in windows)

    if worst_used >= max_used_allowed:
        return (
            "RED_RESERVED",
            f"Protected reserve reached ({worst_used}% used, floor {reserve_floor}% left). Reroute tasks to other channels.",
        )
    if (
        primary.get("minutesUntilReset") is not None
        and primary["minutesUntilReset"] <= near_reset_min
        and primary["usedPercent"] < max_used_allowed
    ):
        return (
            "HARVEST_SOON",
            f"Window resets in {primary['minutesUntilReset']}m ({primary['remainingPercent']}% unused) — prioritize before reset!",
        )
    if worst_used >= warn_used:
        return (
            "AMBER_THROTTLE",
            f"Moderate usage ({worst_used}% used). Reserve for Approve/Reject gates or step down to faster models.",
        )
    return "GREEN", f"Plenty of headroom ({100 - worst_used}% remaining). Full flagship & high effort available."


def probe_fleet(force_models: bool = False) -> dict[str, Any]:
    now_ms = int(time.time() * 1000)
    orca_bin = resolve_orca_bin()
    policy = load_merged_policy()
    orca_specs, custom_specs = load_merged_providers()
    cli_cache = load_json(MODELS_CACHE_FILE, {})

    _, inst_out, _ = run_cmd([orca_bin, "agent", "installed", "--json"], timeout=8.0)
    installed_json = parse_json_object(inst_out) if inst_out.strip().startswith("{") else {}
    installed_ids = {
        a["id"]
        for a in (installed_json.get("result", {}).get("agents") or [])
        if isinstance(a, dict) and a.get("id")
    }

    _, acct_out, _ = run_cmd([orca_bin, "account", "list", "--json"], timeout=10.0)
    acct_json = parse_json_object(acct_out) if acct_out.strip().startswith("{") else {}
    acct_res = acct_json.get("result") or {}
    rate_limits = acct_res.get("rateLimits") or {}

    disabled_set = set(policy.get("disabledProviders") or [])
    channels: list[dict[str, Any]] = []

    for spec in orca_specs:
        pid = spec["id"]
        installed = pid in installed_ids
        rl_key = spec.get("rateLimitKey")
        rl_entry = rate_limits.get(rl_key) if rl_key else None

        authenticated = False
        plan_type: str | None = None
        status_error: str | None = None
        reset_credits = 0

        if pid == "antigravity":
            agy_info = acct_res.get("antigravity") or {}
            agy_bin = find_bin("agy")
            explicitly_signed_out = agy_info.get("chatAgySignedOut") is True
            reported_install = agy_info.get("agyInstalled") is True
            # A local binary alone is not proof of a live signed-in account.  In
            # particular, never override the account service's explicit sign-out.
            authenticated = reported_install and not explicitly_signed_out
            if explicitly_signed_out:
                status_error = "Antigravity reports that the CLI is signed out"
            elif not authenticated:
                status_error = "Antigravity account status is unavailable"
            ver = agy_info.get("chatAgyVersion") or "CLI"
            plan_type = f"AGY {ver}".strip()
        elif isinstance(rl_entry, dict):
            authenticated = rl_entry.get("status") == "ok"
            plan_type = rl_entry.get("planType")
            status_error = rl_entry.get("error")
            rc = rl_entry.get("rateLimitResetCredits")
            if isinstance(rc, dict):
                reset_credits = int(rc.get("availableCount") or 0)

        windows = extract_windows(rl_entry, now_ms) if authenticated else []
        default_model: str | None = None
        models: list[dict[str, Any]] = []

        if authenticated:
            if spec.get("modelDiscovery") == "codex-cache":
                default_model, models = parse_codex_models()
            elif spec.get("modelDiscovery") == "agy-cli":
                models = parse_agy_models(cli_cache, force_models)
                default_model = next((m["id"] for m in models if m.get("recommended")), None)
            elif spec.get("fallbackEfforts"):
                models = [
                    {
                        "id": f"{pid}-default",
                        "group": spec["name"],
                        "description": "Provider default model",
                        "defaultEffort": "medium",
                        "efforts": list(spec.get("fallbackEfforts") or []),
                        "recommended": True,
                    }
                ]

        enabled = pid not in disabled_set
        watermark, recommendation = compute_watermark(authenticated, enabled, windows, policy)
        eligible = enabled and watermark in ("GREEN", "HARVEST_SOON", "AMBER_THROTTLE")
        note = (policy.get("notes") or {}).get(pid)

        channels.append(
            {
                "id": pid,
                "name": spec["name"],
                "shortLabel": spec.get("shortLabel") or pid.upper(),
                "source": "orca",
                "installed": installed,
                "authenticated": authenticated,
                "enabledForOrchestration": eligible,
                "planType": plan_type,
                "statusError": status_error,
                "windows": windows,
                "resetCredits": reset_credits,
                "watermark": watermark,
                "recommendation": recommendation,
                "policyNote": note,
                "defaultModel": default_model,
                "efforts": list(spec.get("fallbackEfforts") or []),
                "modelCount": len(models),
                "models": models,
            }
        )

    for spec in custom_specs:
        pid = spec["id"]
        binary = spec.get("binary") or pid
        bin_path = find_bin(binary)
        installed = bin_path is not None
        authenticated = False
        status_error: str | None = None

        if installed:
            auth_cmd = spec.get("authCheckCmd")
            if isinstance(auth_cmd, list) and auth_cmd:
                c, out, err = run_cmd(auth_cmd, timeout=8.0)
                combined = strip_term_control(out + "\n" + err)
                pat = spec.get("authSuccessPattern")
                authenticated = (c == 0) and (not pat or (pat in combined))
                if not authenticated:
                    status_error = combined.strip().splitlines()[-1] if combined.strip() else "Not authenticated"
            else:
                status_error = "No authentication check configured; credentials cannot be verified"
        else:
            status_error = f"CLI `{binary}` not installed"

        default_model, models = (
            parse_custom_cli_models(spec, cli_cache, force_models) if authenticated else (None, [])
        )
        enabled = pid not in disabled_set
        watermark, recommendation = compute_watermark(authenticated, enabled, [], policy)
        eligible = enabled and watermark in ("GREEN", "HARVEST_SOON", "AMBER_THROTTLE")
        note = (policy.get("notes") or {}).get(pid) or spec.get("budgetNote")

        channels.append(
            {
                "id": pid,
                "name": spec.get("name") or pid,
                "shortLabel": spec.get("shortLabel") or pid.upper(),
                "source": "custom-cli",
                "installed": installed,
                "authenticated": authenticated,
                "enabledForOrchestration": eligible,
                "planType": "CLI",
                "statusError": status_error if not authenticated else None,
                "windows": [],
                "resetCredits": 0,
                "watermark": watermark,
                "recommendation": recommendation,
                "policyNote": note,
                "defaultModel": default_model,
                "efforts": list(spec.get("efforts") or []),
                "modelCount": len(models),
                "models": models,
            }
        )

    atomic_write_json(MODELS_CACHE_FILE, cli_cache)

    active_channels = [c for c in channels if c["authenticated"]]
    pill_parts: list[str] = []
    worst_tone = "success"
    for c in active_channels:
        if c["id"] in disabled_set:
            continue
        label = c["shortLabel"]
        if c["windows"]:
            rem = c["windows"][0]["remainingPercent"]
            pill_parts.append(f"{label} {rem}%")
        else:
            pill_parts.append(f"{label} ?")
        if c["watermark"] == "RED_RESERVED":
            worst_tone = "danger"
        elif c["watermark"] in ("AMBER_THROTTLE", "UNKNOWN_QUOTA") and worst_tone != "danger":
            worst_tone = "warning"

    if not pill_parts:
        pill_text = "Quota: No Active Channels"
        worst_tone = "neutral"
    else:
        pill_text = " · ".join(pill_parts[:4])

    tooltip_lines = [
        f"{c['name']}: "
        + (
            ", ".join(f"{w['label']} {w['remainingPercent']}% left (resets {w['resetDescription']})" for w in c["windows"])
            if c["windows"]
            else ("Quota telemetry unavailable" if c["watermark"] == "UNKNOWN_QUOTA" else "Paused")
        )
        for c in active_channels
    ]

    state = {
        "schemaVersion": 1,
        "updatedAtMs": now_ms,
        "policy": policy,
        "statusBar": {
            "text": pill_text,
            "tone": worst_tone,
            "tooltip": " | ".join(tooltip_lines) if tooltip_lines else "Click to inspect AI provider quotas",
        },
        "activeCount": len(active_channels),
        "channels": channels,
    }
    atomic_write_json(STATE_FILE, state)
    return state


def format_markdown(state: dict[str, Any]) -> str:
    lines = [
        "### Live Fleet Quota, Models & Effort Snapshot",
        "",
        f"- **Policy**: Reserve floor `{state['policy']['reserveFloorPercent']}%` · Throttle warn `{state['policy']['throttleWarnUsedPercent']}%` · Harvest window `<={state['policy']['nearResetMinutes']}m`",
        "",
        "| Channel | Plan / Status | Quota Remaining | Watermark | Top Models & Supported Efforts |",
        "| :--- | :--- | :--- | :--- | :--- |",
    ]
    for c in state["channels"]:
        if not c["authenticated"]:
            continue
        q_str = (
            "<br/>".join(
                f"{w['label']}: **{w['remainingPercent']}%** left (used {w['usedPercent']}%, resets {w['resetDescription']})"
                for w in c["windows"]
            )
            if c["windows"]
            else "Telemetry unavailable (excluded from orchestration)"
        )
        rec_models = [m for m in c["models"] if m.get("recommended")][:3] or c["models"][:3]
        m_str = "<br/>".join(
            f"`{m['id']}` ({','.join(m.get('efforts') or [])})" for m in rec_models
        ) or f"efforts: {','.join(c['efforts'])}"
        lines.append(
            f"| **{c['name']}** (`{c['id']}`) | `{c['planType'] or 'OK'}` | {q_str} | `{c['watermark']}` | {m_str} |"
        )
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description="Probe AI provider quotas, models, and efforts.")
    parser.add_argument("--quick", action="store_true", help="Use cached slow CLI model lists if fresh.")
    parser.add_argument("--force-models", action="store_true", help="Force re-querying all CLI model lists.")
    parser.add_argument("--markdown", action="store_true", help="Print concise Markdown summary table.")
    parser.add_argument("--json", action="store_true", help="Print JSON state to stdout.")
    args = parser.parse_args()

    state = probe_fleet(force_models=args.force_models and not args.quick)
    if args.markdown:
        print(format_markdown(state))
    else:
        print(json.dumps(state, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
