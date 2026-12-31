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
import datetime
import html
import urllib.request
import json
import math
import os
import pathlib
import re
import select
import shutil
import signal
import subprocess
import time
from typing import Any

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
CONFIG_DIR = pathlib.Path.home() / ".config" / "quota-fleet"
CACHE_DIR = pathlib.Path.home() / ".cache" / "quota-fleet"
STATE_FILE = CACHE_DIR / "fleet-state.json"
MODELS_CACHE_FILE = CACHE_DIR / "cli-models-cache.json"
USAGE_CACHE_FILE = CACHE_DIR / "cli-usage-cache.json"
USER_POLICY_FILE = CONFIG_DIR / "user-policy.json"
USER_PROVIDERS_FILE = CONFIG_DIR / "user-providers.json"
OPENCODE_CONFIG_FILE = pathlib.Path.home() / ".config" / "opencode" / "opencode.jsonc"
OPENCODE_CMD_MODELS_FILE = pathlib.Path.home() / ".cache" / "opencode-cmd-provider" / "models.json"

SGR_RE = re.compile(r"\x1b\[[0-9;]*m")
OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
CSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-ln-z]")
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")

MODEL_CACHE_TTL_SEC = 1800  # 30 minutes for slow network model lists
CMD_USAGE_TTL_SEC = 120     # 2 minutes for PTY /usage check in --quick mode

EFFORT_RANK = {
    "off": 0,
    "minimal": 1,
    "low": 2,
    "medium": 3,
    "high": 4,
    "xhigh": 5,
    "max": 6,
    "ultra": 7,
    "default": 8,
}


def strip_term_control(raw: str) -> str:
    cleaned = OSC_RE.sub("", raw)
    return ANSI_RE.sub("", cleaned).replace("\r", "\n")


def normalize_tui_text(raw: str) -> str:
    no_osc = OSC_RE.sub("", raw)
    no_sgr = SGR_RE.sub("", no_osc)
    spaced = CSI_RE.sub(" ", no_sgr).replace("\r", " ").replace("\n", " ")
    return re.sub(r"\s+", " ", spaced).strip()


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


def version_key(ver_str: str) -> tuple[int, ...]:
    nums = [int(x) for x in re.findall(r"\d+", ver_str)]
    return tuple(nums) if nums else (0,)


def resolve_opencode2_bin() -> str | None:
    runtime_base = (
        pathlib.Path.home()
        / "Library"
        / "Application Support"
        / "orca"
        / "agent-runtimes"
        / "opencode2"
    )
    if runtime_base.exists():
        candidates = [
            p / "opencode2"
            for p in runtime_base.iterdir()
            if p.is_dir() and (p / "opencode2").exists()
        ]
        if candidates:
            candidates.sort(key=lambda p: version_key(p.parent.name), reverse=True)
            return str(candidates[0])
    return find_bin("opencode2")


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
            raw = path.read_text(encoding="utf-8")
            # Strip single-line // comments outside strings for .jsonc files
            cleaned = re.sub(r"(?m)^\s*//.*$", "", raw)
            return json.loads(cleaned)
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
        start = raw.find("{")
        end = raw.rfind("}")
        if start != -1 and end > start:
            try:
                value = json.loads(raw[start : end + 1])
                return value if isinstance(value, dict) else {}
            except json.JSONDecodeError:
                return {}
        return {}


def atomic_write_json(path: pathlib.Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.{int(time.time() * 1000)}.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


VALID_TIERS = ("abundant", "standard", "scarce")


def sanitize_tiers(raw: Any) -> dict[str, str]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for pid, val in raw.items():
        if isinstance(pid, str) and isinstance(val, str) and val in VALID_TIERS:
            out[pid] = val
    return out


def sanitize_tripped(raw: Any, now_ms: int) -> dict[str, dict[str, Any]]:
    if not isinstance(raw, dict):
        return {}
    active: dict[str, dict[str, Any]] = {}
    for pid, info in raw.items():
        if not isinstance(pid, str) or not isinstance(info, dict):
            continue
        try:
            until_ms = int(info.get("untilMs", 0))
        except (TypeError, ValueError, OverflowError):
            continue
        if until_ms > now_ms:
            active[pid] = {
                "untilMs": until_ms,
                "reason": str(info.get("reason") or "Rate limit cooldown"),
            }
    return active


def recovery_capacity(raw: Any) -> dict[str, float]:
    if not isinstance(raw, dict):
        return {}
    return {key: float(value) for key, value in raw.items()
            if key in ("antigravity/gemini", "antigravity/3p", "codex/default", "opencode2/default")
            and type(value) in (float, int) and 0.25 <= value <= 4}


def load_merged_policy(now_ms: int | None = None) -> dict[str, Any]:
    ts = now_ms if now_ms is not None else int(time.time() * 1000)
    base = load_json(REPO_ROOT / "policy.default.json", {})
    override = load_json(USER_POLICY_FILE, {})
    merged = {
        "version": 1,
        "reserveFloorPercent": as_int(
            override.get("reserveFloorPercent", base.get("reserveFloorPercent", 20)), 20, 5, 60
        ),
        "throttleWarnUsedPercent": as_int(
            override.get("throttleWarnUsedPercent", base.get("throttleWarnUsedPercent", 50)), 50, 20, 90
        ),
        "nearResetMinutes": as_int(
            override.get("nearResetMinutes", base.get("nearResetMinutes", 30)), 30, 5, 120
        ),
        "disabledProviders": list(override.get("disabledProviders", base.get("disabledProviders", []))),
        "trippedProviders": sanitize_tripped(
            override.get("trippedProviders", base.get("trippedProviders", {})), ts
        ),
        "globalAutoGuard": override.get("globalAutoGuard") is True,
        "recoveryCapacity": {
            **recovery_capacity(base.get("recoveryCapacity")),
            **recovery_capacity(override.get("recoveryCapacity")),
        },
        "channelTiers": {
            **sanitize_tiers(base.get("channelTiers")),
            **sanitize_tiers(override.get("channelTiers")),
        },
        "notes": {**(base.get("notes") or {}), **(override.get("notes") or {})},
    }
    return merged


def mutate_trip_state(provider_id: str, minutes: int | None, reason: str | None) -> None:
    now_ms = int(time.time() * 1000)
    current = load_json(USER_POLICY_FILE, {})
    if not isinstance(current, dict):
        current = {}
    tripped = sanitize_tripped(current.get("trippedProviders"), now_ms)
    if minutes is None or minutes <= 0:
        tripped.pop(provider_id, None)
    else:
        clamped_min = as_int(minutes, 30, 1, 1440)
        tripped[provider_id] = {
            "untilMs": now_ms + clamped_min * 60_000,
            "reason": (reason or "Rate limit hit").strip(),
        }
    current["version"] = 1
    current["trippedProviders"] = tripped
    atomic_write_json(USER_POLICY_FILE, current)


def mutate_channel_note(provider_id: str, note: str) -> None:
    current = load_json(USER_POLICY_FILE, {})
    if not isinstance(current, dict):
        current = {}
    notes = current.get("notes") if isinstance(current.get("notes"), dict) else {}
    cleaned = note.strip()
    if cleaned:
        notes[provider_id] = cleaned
    else:
        notes.pop(provider_id, None)
    current["version"] = 1
    current["notes"] = notes
    atomic_write_json(USER_POLICY_FILE, current)


def mutate_channel_tier(provider_id: str, tier: str) -> None:
    if tier not in VALID_TIERS:
        raise ValueError(f"Invalid tier `{tier}`; expected one of {VALID_TIERS}")
    current = load_json(USER_POLICY_FILE, {})
    if not isinstance(current, dict):
        current = {}
    tiers = sanitize_tiers(current.get("channelTiers"))
    tiers[provider_id] = tier
    current["version"] = 1
    current["channelTiers"] = tiers
    atomic_write_json(USER_POLICY_FILE, current)


def set_opencode2_active_model(selector: str) -> None:
    spec = selector.strip()
    if not spec:
        return
    if not spec.startswith("commandcode/") and "/" in spec and not spec.startswith(("opencode/", "opencode-go/")):
        spec = f"commandcode/{spec}"

    if OPENCODE_CONFIG_FILE.exists():
        raw_text = OPENCODE_CONFIG_FILE.read_text(encoding="utf-8")
        has_comments = bool(re.search(r"(?m)^\s*//", raw_text))
        parsed = load_json(OPENCODE_CONFIG_FILE, None)
        if isinstance(parsed, dict) and not has_comments:
            parsed["model"] = spec
            atomic_write_json(OPENCODE_CONFIG_FILE, parsed)
        else:
            updated, count = re.subn(
                r'("model"\s*:\s*)"[^"]*"',
                lambda m: f'{m.group(1)}{json.dumps(spec)}',
                raw_text,
                count=1,
            )
            if count > 0:
                OPENCODE_CONFIG_FILE.write_text(updated, encoding="utf-8")
            elif isinstance(parsed, dict):
                parsed["model"] = spec
                atomic_write_json(OPENCODE_CONFIG_FILE, parsed)
            else:
                raise RuntimeError(f"Cannot safely update model in {OPENCODE_CONFIG_FILE}: invalid JSONC")
    else:
        atomic_write_json(
            OPENCODE_CONFIG_FILE,
            {"$schema": "https://opencode.ai/config.json", "model": spec, "plugins": ["opencode-cmd-provider"]},
        )

    oc2_bin = resolve_opencode2_bin()
    if oc2_bin:
        run_cmd([oc2_bin, "reload"], timeout=6.0)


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


def public_catalog_rows(page: str) -> dict[str, float | None]:
    """Only take scores for exact model links in the public pricing table."""
    rows = {}
    def plain(cell: str) -> str:
        return html.unescape(re.sub(r"<[^>]*>", "", cell)).strip()

    for table in re.findall(r"<table\b[^>]*>(.*?)</table>", page, re.S | re.I):
        headers = [plain(h).rstrip("↕").strip().casefold()
                   for h in re.findall(r"<th\b[^>]*>(.*?)</th>", table, re.S | re.I)]
        if "model" not in headers or "intelligence" not in headers:
            continue
        name, score = headers.index("model"), headers.index("intelligence")
        for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table, re.S | re.I):
            cells = re.findall(r"<td\b[^>]*>(.*?)</td>", row, re.S | re.I)
            if len(cells) != len(headers):
                continue
            model = re.search(r'href="/models/([a-z0-9-]+)"', cells[name])
            if not model:
                continue
            value = plain(cells[score])
            rating = float(value) if re.fullmatch(r"[0-9]{1,3}(?:[.][0-9]+)?", value) else None
            rows[model.group(1)] = rating if rating is not None and 0 < rating <= 100 else None
    return rows


def catalog_page(url: str) -> dict:
    request = urllib.request.Request(url, headers={"User-Agent": "QuotaFleet/0.2"})
    with urllib.request.urlopen(request, timeout=5) as response:
        rows = public_catalog_rows(response.read(8 * 1024 * 1024).decode("utf-8"))
    if not rows or not any(rows.values()):
        raise ValueError("No comparable model rows")
    return rows


def public_catalog(force: bool = False) -> dict:
    # Fixed public URLs. Never include a session, subscription, model ID or account in a request.
    path = CACHE_DIR / "public-catalog.json"
    cached = load_json(path, {})
    timestamp = int(time.time())
    if force or timestamp >= cached.get("retryAt", 0):
        try:
            scores = catalog_page("https://commandcode.ai/models")
            included = catalog_page("https://commandcode.ai/docs/plans/goat")
            cached = {"scores": scores, "goat": sorted(included), "ts": timestamp,
                      "retryAt": timestamp + 86400}
        except (OSError, ValueError, TimeoutError):
            cached["retryAt"] = timestamp + 3600
        atomic_write_json(path, cached)
    return cached if 0 <= timestamp - cached.get("ts", 0) <= 7 * 86400 else {}


def enrich_catalog(channels: list[dict], catalog: dict) -> None:
    scores = catalog.get("scores", {})
    included = set(catalog.get("goat", []))
    for channel in channels:
        if channel["source"] != "orca":
            continue
        for model in channel["models"]:
            slug = re.sub(r"[._:]", "-", model["id"].rsplit("/", 1)[-1].lower())
            if scores.get(slug) is not None:
                model["intelligence"] = scores[slug]
            if channel["id"] == "opencode2" and (channel.get("planType") or "").upper().startswith("GOAT"):
                model["planIncluded"] = (slug in included) if included else None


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
                "recommended": bool(default_model and slug == default_model),
            }
        )
    if models and not any(m.get("recommended") for m in models):
        models[0]["recommended"] = True
    if not default_model and models:
        default_model = models[0]["id"]
    return default_model, models


def parse_opencode2_config_default() -> tuple[str | None, str | None]:
    cfg = load_json(OPENCODE_CONFIG_FILE, {})
    raw_model = cfg.get("model") if isinstance(cfg, dict) else None
    if not isinstance(raw_model, str) or not raw_model.strip():
        return None, None
    spec = raw_model.strip()
    effort: str | None = None
    if "#" in spec:
        spec, effort = spec.split("#", 1)
    if spec.startswith("commandcode/"):
        spec = spec[len("commandcode/") :]
    return spec or None, effort or None


def probe_opencode2_auth(oc2_bin: str | None) -> tuple[bool, str | None]:
    if not oc2_bin or not pathlib.Path(oc2_bin).exists():
        return False, "OpenCode 2 runtime binary not found"
    code, out, err = run_cmd([oc2_bin, "auth", "list"], timeout=6.0)
    combined = strip_term_control(out + "\n" + err)
    if code == 0 and "commandcode" in combined.lower() and "stored" in combined.lower():
        return True, None
    return False, "CommandCode credentials not stored in OpenCode 2"


def parse_opencode2_models_catalog(
    catalog_data: dict[str, Any],
    default_model: str | None = None,
    default_effort: str | None = None,
) -> list[dict[str, Any]]:
    rows = catalog_data.get("rows") if isinstance(catalog_data, dict) else None
    if not isinstance(rows, list):
        return []

    scored: list[tuple[tuple[int, float, str], dict[str, Any]]] = []
    for row in rows:
        if not isinstance(row, dict) or not row.get("id"):
            continue
        mid = str(row["id"]).strip()
        name = str(row.get("name") or mid).strip()
        raw_efforts = [str(e) for e in (row.get("efforts") or []) if isinstance(e, str) and e]
        raw_efforts.sort(key=lambda e: EFFORT_RANK.get(e, 99))
        efforts = raw_efforts or ["default"]

        if mid == default_model and default_effort and default_effort in efforts:
            def_eff = default_effort
        elif "high" in efforts:
            def_eff = "high"
        else:
            def_eff = efforts[-1]

        cost = row.get("cost") if isinstance(row.get("cost"), dict) else {}
        out_cost = float(cost.get("output", 99.0)) if isinstance(cost.get("output"), (int, float)) else 99.0
        low_id = mid.lower()
        is_default = bool(default_model and mid == default_model)
        is_featured = is_default or any(
            k in low_id for k in ("deepseek-v4", "qwen4", "qwen3.8", "kimi-k3", "glm-5")
        )
        low_cost_pool = out_cost <= 5.0

        priority = 0 if is_default else (1 if is_featured else (2 if low_cost_pool else 3))
        entry = {
            "id": mid,
            "group": "CommandCode (via OC2)",
            "description": name,
            "defaultEffort": def_eff,
            "efforts": efforts,
            "recommended": is_featured,
            "lowCostPool": low_cost_pool,
        }
        scored.append(((priority, out_cost, low_id), entry))

    scored.sort(key=lambda item: item[0])
    return [entry for _, entry in scored]


def parse_opencode2_cmd_models(
    oc2_bin: str | None,
    cli_cache: dict[str, Any],
    force: bool,
    default_model: str | None,
    default_effort: str | None,
) -> list[dict[str, Any]]:
    if OPENCODE_CMD_MODELS_FILE.exists():
        catalog = load_json(OPENCODE_CMD_MODELS_FILE, {})
        parsed = parse_opencode2_models_catalog(catalog, default_model, default_effort)
        if parsed:
            return parsed

    now = time.time()
    cached = cli_cache.get("opencode2")
    if not force and isinstance(cached, dict) and cached.get("models") and now - cached.get("ts", 0) < MODEL_CACHE_TTL_SEC:
        return cached["models"]

    if not oc2_bin:
        return []
    code, out, _ = run_cmd([oc2_bin, "models"], timeout=10.0)
    if code != 0 or not out.strip():
        return []
    models: list[dict[str, Any]] = []
    for raw_line in strip_term_control(out).splitlines():
        s = raw_line.strip()
        if not s.startswith("commandcode/"):
            continue
        mid = s[len("commandcode/") :]
        models.append(
            {
                "id": mid,
                "group": "CommandCode (via OC2)",
                "description": mid,
                "defaultEffort": default_effort or "high",
                "efforts": ["low", "medium", "high", "xhigh", "max"],
                "recommended": bool(default_model and mid == default_model),
            }
        )
    if models:
        cli_cache["opencode2"] = {"ts": now, "models": models}
    return models


def parse_agy_models_text(raw: str) -> list[dict[str, Any]]:
    text = strip_term_control(raw)
    families: dict[str, dict[str, Any]] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.lower().startswith("fetching available models"):
            continue
        m = re.match(r"^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$", line)
        if not m:
            continue
        mid, label = m.group(1).strip(), m.group(2).strip()
        eff_match = re.match(r"^(.+)-(low|medium|high|xhigh|max|ultra)$", mid)
        if eff_match:
            base_id, eff = eff_match.group(1), eff_match.group(2)
            group = "Claude / 3P (via AGY)" if base_id.startswith(("claude-", "gpt-")) else "Gemini (Antigravity)"
            entry = families.setdefault(
                base_id,
                {
                    "id": base_id,
                    "group": group,
                    "description": re.sub(r"\s*\([^)]+\)\s*$", "", label),
                    "defaultEffort": "high",
                    "efforts": [],
                    "variants": [],
                    "recommended": False,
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
    for item in result:
        item["efforts"].sort(key=lambda e: EFFORT_RANK.get(e, 99))
        if "high" in item["efforts"]:
            item["defaultEffort"] = "high"
        elif item["efforts"]:
            item["defaultEffort"] = item["efforts"][-1]

    gemini_candidates = [m for m in result if m["id"].startswith("gemini-") and "orchestrator" not in m["id"]]
    preferred_gemini = next((m for m in gemini_candidates if "carbon" in m["id"]), None) or (
        gemini_candidates[0] if gemini_candidates else None
    )
    if preferred_gemini:
        preferred_gemini["recommended"] = True
    secondary_gemini = next((m for m in gemini_candidates if "neon" in m["id"] and m is not preferred_gemini), None)
    if secondary_gemini:
        secondary_gemini["recommended"] = True

    claude_candidates = [m for m in result if m["id"].startswith("claude-")]
    preferred_claude = next((m for m in claude_candidates if "opus" in m["id"]), None) or (
        claude_candidates[0] if claude_candidates else None
    )
    if preferred_claude:
        preferred_claude["recommended"] = True

    return result


def parse_agy_models(cli_cache: dict[str, Any], force: bool) -> list[dict[str, Any]]:
    now = time.time()
    cached = cli_cache.get("antigravity")
    if (
        not force
        and isinstance(cached, dict)
        and cached.get("models")
        and now - cached.get("ts", 0) < MODEL_CACHE_TTL_SEC
    ):
        return cached.get("models", [])

    agy_bin = find_bin("agy") or str(pathlib.Path.home() / ".local" / "bin" / "agy")
    if not pathlib.Path(agy_bin).exists():
        return cached.get("models", []) if isinstance(cached, dict) else []

    code, out, err = run_cmd([agy_bin, "models"], timeout=15.0)
    combined = out + "\n" + err
    if code != 0 and not combined.strip():
        return cached.get("models", []) if isinstance(cached, dict) else []

    result = parse_agy_models_text(combined)
    if result:
        cli_cache["antigravity"] = {"ts": now, "models": result}
    return result


def parse_iso_reset(iso_str: Any, now_ms: int) -> tuple[int | None, str, int | None]:
    if not isinstance(iso_str, str) or not iso_str.strip():
        return None, "", None
    try:
        dt = datetime.datetime.fromisoformat(iso_str.strip().replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        resets_ms = int(dt.timestamp() * 1000)
        mins_left = max(0, int((resets_ms - now_ms) // 60_000))
        local_dt = dt.astimezone()
        if mins_left <= 20 * 60:
            desc = local_dt.strftime("%H:%M")
        else:
            desc = local_dt.strftime("%b %d %H:%M")
        return resets_ms, desc, mins_left
    except Exception:
        return None, "", None


def parse_agy_usage_json(raw: str, now_ms: int) -> tuple[list[dict[str, Any]], str | None]:
    payload = parse_json_object(raw)
    if not payload:
        return [], "Antigravity `agy usage --json` returned invalid JSON"
    if payload.get("status") not in ("SUCCESS", "ok", None):
        return [], f"Antigravity usage status: {payload.get('status')}"

    groups = payload.get("command", {}).get("data", {}).get("groups")
    if not isinstance(groups, list) or not groups:
        return [], "Antigravity usage response contained no quota groups"

    windows: list[dict[str, Any]] = []
    for grp in groups:
        if not isinstance(grp, dict):
            continue
        gname = str(grp.get("name") or "").strip()
        is_gemini = "gemini" in gname.lower()
        pool = "gemini" if is_gemini else "3p"
        prefix = "Gemini" if is_gemini else "Claude/3P"

        buckets = [b for b in (grp.get("buckets") or []) if isinstance(b, dict)]
        buckets.sort(key=lambda b: 0 if b.get("window") == "5h" else 1)
        for b in buckets:
            frac = b.get("remaining_fraction")
            if frac is None:
                continue
            try:
                rem = max(0, min(100, int(round(float(frac) * 100))))
            except (TypeError, ValueError, OverflowError):
                continue
            used = max(0, min(100, 100 - rem))
            wtype = str(b.get("window") or "")
            wlabel = "5h" if wtype == "5h" else ("Weekly" if wtype == "weekly" else wtype.title() or "Window")
            win_mins = 300 if wtype == "5h" else (10080 if wtype == "weekly" else (43200 if wtype == "monthly" else None))
            resets_ms, desc, mins_left = parse_iso_reset(b.get("reset_time"), now_ms)
            windows.append(
                {
                    "key": str(b.get("id") or f"{pool}-{wtype}"),
                    "label": f"{prefix} {wlabel}",
                    "pool": pool,
                    "usedPercent": used,
                    "remainingPercent": rem,
                    "resetsAtMs": resets_ms,
                    "resetDescription": desc,
                    "minutesUntilReset": mins_left,
                    "windowMinutes": win_mins,
                }
            )

    if not windows:
        return [], "Antigravity usage buckets were empty"
    return windows, None


def probe_agy_usage(now_ms: int) -> tuple[list[dict[str, Any]], str | None]:
    agy_bin = find_bin("agy") or str(pathlib.Path.home() / ".local" / "bin" / "agy")
    if not pathlib.Path(agy_bin).exists():
        return [], "CLI `agy` not found"
    code, out, err = run_cmd([agy_bin, "usage", "--json"], timeout=15.0)
    if code != 0 and not out.strip():
        detail = strip_term_control(err).strip().splitlines()
        return [], (detail[-1] if detail else "Failed to query `agy usage --json`")
    return parse_agy_usage_json(out if out.strip() else err, now_ms)


def parse_rel_duration_minutes(raw_dur: str | None) -> int | None:
    if not raw_dur:
        return None
    total = 0
    matched = False
    for pat, mult in (
        (r"(\d+)\s*(?:days?|d)\b", 1440),
        (r"(\d+)\s*(?:hours?|hrs?|h)\b", 60),
        (r"(\d+)\s*(?:minutes?|mins?|m)\b", 1),
    ):
        m = re.search(pat, raw_dur, re.I)
        if m:
            total += int(m.group(1)) * mult
            matched = True
    return total if matched else None


def parse_cmd_usage_text(raw: str, now_ms: int) -> tuple[list[dict[str, Any]], str | None, str | None]:
    norm = normalize_tui_text(raw)
    if not norm:
        return [], None, "Empty output from Command Code `/usage`"
    low = norm.lower()
    if "not logged in" in low or "session expired" in low or "run cmd login" in low:
        return [], None, "Command Code session is not authenticated"

    if "USAGE " in norm:
        norm = norm[norm.rfind("USAGE ") :]

    plan_label: str | None = None
    plan_m = re.search(
        r"\b([A-Za-z0-9-]{2,20}\s+Plan)\s*·\s*(active|trialing|past_due|canceled|inactive)",
        norm,
        re.I,
    )
    if plan_m:
        plan_label = plan_m.group(1).strip()
    extra_m = re.search(r"Extra\s+Credits:\s*(\$[0-9.,]+)", norm, re.I)
    if extra_m:
        extra_val = extra_m.group(1).strip()
        plan_label = f"{plan_label} · +{extra_val}" if plan_label else f"CMD · +{extra_val}"

    windows: list[dict[str, Any]] = []

    m_5h = re.search(
        r"5-hour\s+[█▓▒░ ]*?(\d{1,3})%\s*(?:used\s*)?(?:·\s*resets\s+in\s+([0-9a-zA-Z ]+?))?(?=\s+Weekly|\s+Monthly|\s+Full breakdown|\s+Press|$)",
        norm,
        re.I,
    )
    if m_5h:
        used_5h = max(0, min(100, int(m_5h.group(1))))
        dur_str = (m_5h.group(2) or "").strip()
        mins = parse_rel_duration_minutes(dur_str)
        windows.append(
            {
                "key": "session",
                "label": "5h Window",
                "pool": "default",
                "usedPercent": used_5h,
                "remainingPercent": max(0, 100 - used_5h),
                "resetsAtMs": (now_ms + mins * 60_000) if mins is not None else None,
                "resetDescription": f"in {dur_str}" if dur_str else "",
                "minutesUntilReset": mins,
                "windowMinutes": 300,
            }
        )

    m_wk = re.search(
        r"Weekly\s+[█▓▒░ ]*?(\d{1,3})%\s*(?:used\s*)?(?:·\s*resets\s+in\s+([0-9a-zA-Z ]+?))?(?=\s+Monthly|\s+Full breakdown|\s+Press|$)",
        norm,
        re.I,
    )
    if m_wk:
        used_wk = max(0, min(100, int(m_wk.group(1))))
        dur_str = (m_wk.group(2) or "").strip()
        mins = parse_rel_duration_minutes(dur_str)
        windows.append(
            {
                "key": "weekly",
                "label": "Weekly",
                "pool": "default",
                "usedPercent": used_wk,
                "remainingPercent": max(0, 100 - used_wk),
                "resetsAtMs": (now_ms + mins * 60_000) if mins is not None else None,
                "resetDescription": f"in {dur_str}" if dur_str else "",
                "minutesUntilReset": mins,
                "windowMinutes": 10080,
            }
        )

    header_section = re.split(r"Usage\s+limits", norm, maxsplit=1, flags=re.I)[0]
    m_mo = re.search(r"[█▓▒░][█▓▒░ ]*?(\d{1,3})%\s*used", header_section, re.I)
    if m_mo:
        used_mo = max(0, min(100, int(m_mo.group(1))))
        renew_m = re.search(r"(\d+\s+(?:days?|hours?))\s+to\s+renew", norm, re.I)
        renew_str = renew_m.group(1).strip() if renew_m else ""
        mins = parse_rel_duration_minutes(renew_str)
        windows.append(
            {
                "key": "monthly",
                "label": "Monthly Plan",
                "pool": "default",
                "usedPercent": used_mo,
                "remainingPercent": max(0, 100 - used_mo),
                "resetsAtMs": (now_ms + mins * 60_000) if mins is not None else None,
                "resetDescription": f"in {renew_str}" if renew_str else "",
                "minutesUntilReset": mins,
                "windowMinutes": 43200,
            }
        )

    if not windows:
        return [], plan_label, "Unable to parse Command Code `/usage` quota windows"
    return windows, plan_label, None


def run_cmd_pty_usage(binary_path: str, timeout: float = 9.0) -> tuple[int, str]:
    if os.name != "posix":
        return 1, "PTY probing requires POSIX environment"
    import pty

    master, slave = pty.openpty()
    proc: subprocess.Popen[bytes] | None = None
    buf = bytearray()
    try:
        env = {
            **build_extended_env(),
            "TERM": "xterm-256color",
            "COLUMNS": "120",
            "LINES": "45",
        }
        env.pop("NO_COLOR", None)
        proc = subprocess.Popen(
            [binary_path, "--no-session", "--skip-onboarding", "--no-auto-update", "--safe-mode", "-t"],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
            close_fds=True,
            env=env,
        )
        os.close(slave)
        slave = -1

        step = 0
        t0 = time.monotonic()
        t_step = t0
        while time.monotonic() - t0 < timeout:
            rlist, _, _ = select.select([master], [], [], 0.15)
            if rlist:
                try:
                    chunk = os.read(master, 8192)
                    if not chunk:
                        break
                    buf.extend(chunk)
                except OSError:
                    break

            norm = normalize_tui_text(buf.decode("utf-8", errors="ignore"))
            now = time.monotonic()
            if step == 0 and ("shortcuts" in norm or "Ask your question" in norm or now - t0 > 1.8):
                os.write(master, b"/usage\r")
                step = 1
                t_step = now
            elif step == 1 and now - t_step > 0.25:
                os.write(master, b"\r")
                step = 2
                t_step = now
            elif step == 2:
                if "Usage limits" in norm and ("Weekly" in norm or "Full breakdown" in norm):
                    time.sleep(0.15)
                    while select.select([master], [], [], 0.05)[0]:
                        try:
                            extra = os.read(master, 8192)
                            if not extra:
                                break
                            buf.extend(extra)
                        except OSError:
                            break
                    break
                if now - t_step > 6.5:
                    break
        return 0, buf.decode("utf-8", errors="ignore")
    except Exception as exc:
        return 1, str(exc)
    finally:
        if slave != -1:
            try:
                os.close(slave)
            except OSError:
                pass
        if proc is not None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except OSError:
                pass
            try:
                proc.wait(timeout=0.8)
            except Exception:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait(timeout=0.5)
                except Exception:
                    pass
        try:
            os.close(master)
        except OSError:
            pass


def probe_cmd_usage(
    binary_path: str, usage_cache: dict[str, Any], now_ms: int, force_refresh: bool
) -> tuple[list[dict[str, Any]], str | None, str | None]:
    now_sec = now_ms / 1000.0
    cached = usage_cache.get("commandcode")
    if (
        not force_refresh
        and isinstance(cached, dict)
        and cached.get("windows")
        and now_sec - float(cached.get("ts", 0)) < CMD_USAGE_TTL_SEC
    ):
        refreshed_wins: list[dict[str, Any]] = []
        for w in cached["windows"]:
            if not isinstance(w, dict):
                continue
            resets_at = w.get("resetsAtMs")
            mins_left = (
                max(0, int((int(resets_at) - now_ms) // 60_000))
                if isinstance(resets_at, (int, float))
                else w.get("minutesUntilReset")
            )
            refreshed_wins.append({**w, "minutesUntilReset": mins_left})
        return refreshed_wins, cached.get("planType"), None

    code, raw_out = run_cmd_pty_usage(binary_path, timeout=9.0)
    if code != 0 and not raw_out.strip():
        return [], None, f"Command Code `/usage` probe failed: {raw_out}"

    windows, plan_label, err = parse_cmd_usage_text(raw_out, now_ms)
    if windows:
        usage_cache["commandcode"] = {
            "ts": now_sec,
            "windows": windows,
            "planType": plan_label,
        }
    return windows, plan_label, err


def parse_custom_cli_models(
    spec: dict[str, Any],
    cli_cache: dict[str, Any],
    force: bool,
    hinted_default: str | None = None,
) -> tuple[str | None, list[dict[str, Any]]]:
    pid = spec["id"]
    default_model: str | None = hinted_default
    def_cmd = spec.get("defaultModelCmd")
    if not default_model and isinstance(def_cmd, list) and def_cmd:
        c, out, _ = run_cmd(def_cmd, timeout=6.0)
        if c == 0 and out.strip():
            cleaned = strip_term_control(out).strip().splitlines()[-1].strip().strip('"')
            if cleaned and " " not in cleaned:
                default_model = cleaned

    now = time.time()
    cached = cli_cache.get(pid)
    if (
        not force
        and isinstance(cached, dict)
        and cached.get("models")
        and now - cached.get("ts", 0) < MODEL_CACHE_TTL_SEC
    ):
        eff_default = default_model or cached.get("defaultModel")
        models = cached.get("models", [])
        for m in models:
            if isinstance(m, dict) and eff_default and m.get("id") == eff_default:
                m["recommended"] = True
        return eff_default, models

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
    models = []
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
                    "recommended": bool(
                        mid == default_model or (is_pref and ("deepseek-v4" in mid or "qwen4" in mid or ":free" in mid))
                    ),
                    "lowCostPool": is_pref,
                }
            )
        elif (len(s) < 28 and " " not in s) or s in (
            "Open Source",
            "Stealth",
            "Anthropic",
            "OpenAI",
            "Google",
            "Meta",
            "xAI",
            "Sakana",
            "Amazon",
        ):
            current_group = s

    if models:
        cli_cache[pid] = {"ts": now, "defaultModel": default_model, "models": models}
    return default_model, models


def extract_windows(rl_entry: dict[str, Any] | None, now_ms: int) -> list[dict[str, Any]]:
    if not isinstance(rl_entry, dict):
        return []
    default_durations = {"session": 300, "weekly": 10080, "monthly": 43200}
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
        mins_left = (
            int(max(0, (int(resets_at) - now_ms) // 60000))
            if isinstance(resets_at, (int, float))
            else None
        )
        raw_wm = w.get("windowMinutes")
        win_mins = (
            int(round(float(raw_wm)))
            if isinstance(raw_wm, (int, float)) and raw_wm > 0
            else default_durations.get(key)
        )
        windows.append(
            {
                "key": key,
                "label": label,
                "pool": "default",
                "usedPercent": used,
                "remainingPercent": max(0, 100 - used),
                "resetsAtMs": int(resets_at) if isinstance(resets_at, (int, float)) else None,
                "resetDescription": w.get("resetDescription") or "",
                "minutesUntilReset": mins_left,
                "windowMinutes": win_mins,
            }
        )
    return windows


def infer_window_minutes(key: Any, label: Any, explicit: Any = None) -> int | None:
    if isinstance(explicit, (int, float)) and not isinstance(explicit, bool) and explicit > 0:
        return int(round(float(explicit)))
    hay = f"{key or ''} {label or ''}".lower()
    if "5h" in hay or "5-hour" in hay or "session" in hay:
        return 300
    if "week" in hay or re.search(r"\bwk\b", hay):
        return 10080
    if "month" in hay or re.search(r"\bmo\b", hay):
        return 43200
    if "24h" in hay or "day" in hay or "daily" in hay:
        return 1440
    return None


def classify_pace_mode(
    pace: float,
    remaining_pct: int,
    window_mins: int | None,
    mins_until_reset: int | None,
    reserve_floor: int,
) -> str:
    if remaining_pct <= reserve_floor or pace < 0.85:
        return "CONSERVE"
    if remaining_pct < reserve_floor + 10:
        return "BALANCED"
    if pace >= 2.0 or (
        window_mins is not None
        and window_mins >= 10080
        and mins_until_reset is not None
        and mins_until_reset <= 720
        and remaining_pct >= reserve_floor + 15
    ):
        return "HAMMER"
    if pace >= 1.25:
        return "PUSH"
    return "BALANCED"


def enrich_window_pace(w: dict[str, Any], reserve_floor: int) -> dict[str, Any]:
    win_mins = infer_window_minutes(w.get("key"), w.get("label"), w.get("windowMinutes"))
    mins_left = w.get("minutesUntilReset")
    used = as_int(w.get("usedPercent"), 0, 0, 100)
    rem = as_int(w.get("remainingPercent"), max(0, 100 - used), 0, 100)
    if not isinstance(mins_left, (int, float)) or isinstance(mins_left, bool) or not win_mins or win_mins <= 0:
        return {**w, "windowMinutes": win_mins, "pace": None, "paceMode": None}

    rem_mins = max(3.0, float(mins_left))
    time_rem_frac = min(1.0, max(0.001, rem_mins / float(win_mins)))
    quota_rem_frac = min(1.0, max(0.0, float(rem) / 100.0))
    raw_pace = quota_rem_frac / time_rem_frac
    pace = min(99.9, math.floor(raw_pace * 100.0 + 0.5) / 100.0)
    mode = classify_pace_mode(pace, rem, win_mins, int(mins_left), reserve_floor)
    return {**w, "windowMinutes": win_mins, "pace": pace, "paceMode": mode}


def summarize_pool_pace(pool_wins: list[dict[str, Any]], reserve_floor: int) -> dict[str, Any] | None:
    paced = [w for w in pool_wins if isinstance(w.get("pace"), (int, float)) and w.get("paceMode")]
    if not paced:
        return None
    conserve_wins = [
        w
        for w in paced
        if as_int(w.get("remainingPercent"), 100, 0, 100) <= reserve_floor or w.get("paceMode") == "CONSERVE"
    ]
    if conserve_wins:
        tightest = min(conserve_wins, key=lambda w: float(w["pace"]))
        return {"pace": float(tightest["pace"]), "paceMode": "CONSERVE"}

    sustained = [w for w in paced if (w.get("windowMinutes") or 0) >= 10080]
    candidates = sustained if sustained else paced
    if any(float(w["pace"]) < 1.0 for w in candidates):
        pick = min(candidates, key=lambda w: float(w["pace"]))
        return {"pace": float(pick["pace"]), "paceMode": str(pick["paceMode"])}

    surplus = [w for w in candidates if w.get("paceMode") in ("HAMMER", "PUSH")]
    if surplus:
        pick = max(surplus, key=lambda w: (3 if w["paceMode"] == "HAMMER" else 2, float(w["pace"])))
        return {"pace": float(pick["pace"]), "paceMode": str(pick["paceMode"])}

    pick = min(candidates, key=lambda w: float(w["pace"]))
    return {"pace": float(pick["pace"]), "paceMode": "BALANCED"}


def compute_channel_pace(
    raw_windows: list[dict[str, Any]], reserve_floor: int
) -> tuple[list[dict[str, Any]], float | None, str | None, dict[str, dict[str, Any]]]:
    enriched = [enrich_window_pace(w, reserve_floor) for w in raw_windows]
    by_pool: dict[str, list[dict[str, Any]]] = {}
    pool_worsts: dict[str, int] = {}
    for w in enriched:
        pool = str(w.get("pool") or "default")
        by_pool.setdefault(pool, []).append(w)
        used = as_int(w.get("usedPercent"), 0, 0, 100)
        pool_worsts[pool] = max(pool_worsts.get(pool, 0), used)

    pool_paces: dict[str, dict[str, Any]] = {}
    for pool, pwins in by_pool.items():
        summary = summarize_pool_pace(pwins, reserve_floor)
        if summary is not None:
            pool_paces[pool] = summary

    max_allowed = max(5, 100 - reserve_floor)
    routable = [(p, info) for p, info in pool_paces.items() if pool_worsts.get(p, 0) < max_allowed]
    active = routable if routable else list(pool_paces.items())
    if not active:
        return enriched, None, None, pool_paces

    conserve = [info for _, info in active if info["paceMode"] == "CONSERVE"]
    if conserve:
        pick = min(conserve, key=lambda info: float(info["pace"]))
        return enriched, float(pick["pace"]), "CONSERVE", pool_paces

    surplus = [info for _, info in active if info["paceMode"] in ("HAMMER", "PUSH")]
    if surplus:
        pick = max(surplus, key=lambda info: (3 if info["paceMode"] == "HAMMER" else 2, float(info["pace"])))
        return enriched, float(pick["pace"]), str(pick["paceMode"]), pool_paces

    pick = min((info for _, info in active), key=lambda info: float(info["pace"]))
    return enriched, float(pick["pace"]), "BALANCED", pool_paces


def compute_watermark(
    authenticated: bool,
    enabled: bool,
    windows: list[dict[str, Any]],
    policy: dict[str, Any],
    provider_id: str = "",
    quota_expected: bool = True,
    now_ms: int | None = None,
) -> tuple[str, str]:
    if not authenticated:
        return "INACTIVE", "Not signed in or credentials unavailable."
    if not enabled:
        return "DISABLED", "Paused by user policy toggle; excluded from orchestration."

    ts = now_ms if now_ms is not None else int(time.time() * 1000)
    tripped = sanitize_tripped(policy.get("trippedProviders"), ts)
    if provider_id and provider_id in tripped:
        info = tripped[provider_id]
        mins = max(1, int((info["untilMs"] - ts + 59_999) // 60_000))
        return (
            "RED_RESERVED",
            f"Circuit breaker tripped ({info['reason']}) — cooling down for {mins}m.",
        )

    if not windows:
        if quota_expected:
            return "UNKNOWN_QUOTA", "Quota telemetry is unavailable; excluded from orchestration until verified."
        return (
            "UNMETERED",
            "Authenticated CLI without % telemetry — eligible per channel toggle (auto-trips on rate limit).",
        )

    reserve_floor = as_int(policy.get("reserveFloorPercent"), 20, 5, 60)
    warn_used = as_int(policy.get("throttleWarnUsedPercent"), 50, 20, 90)
    near_reset_min = as_int(policy.get("nearResetMinutes"), 30, 5, 120)
    max_used_allowed = max(5, 100 - reserve_floor)

    enriched_wins, ch_pace, ch_pace_mode, pool_paces = compute_channel_pace(windows, reserve_floor)

    pool_worsts: dict[str, int] = {}
    for w in enriched_wins:
        pool = str(w.get("pool") or "default")
        used = as_int(w.get("usedPercent"), 0, 0, 100)
        pool_worsts[pool] = max(pool_worsts.get(pool, 0), used)

    worst_used = max(pool_worsts.values())

    if all(u >= max_used_allowed for u in pool_worsts.values()):
        return (
            "RED_RESERVED",
            f"Protected reserve reached ({worst_used}% used, floor {reserve_floor}% left). Reroute tasks to other channels.",
        )

    if any(u >= max_used_allowed for u in pool_worsts.values()):
        healthy = [f"{p} ({100 - u}% left)" for p, u in pool_worsts.items() if u < max_used_allowed]
        exhausted = [f"{p} ({100 - u}% left)" for p, u in pool_worsts.items() if u >= max_used_allowed]
        return (
            "AMBER_THROTTLE",
            f"Sub-pool reserve reached on {', '.join(exhausted)} — route only to healthy sub-pool: {', '.join(healthy)}.",
        )

    for w in enriched_wins:
        mins = w.get("minutesUntilReset")
        used = as_int(w.get("usedPercent"), 0, 0, 100)
        pool = str(w.get("pool") or "default")
        if (
            isinstance(mins, int)
            and mins <= near_reset_min
            and used < max_used_allowed
            and pool_worsts.get(pool, 0) < max_used_allowed
        ):
            return (
                "HARVEST_SOON",
                f"{w.get('label', 'Window')} resets in {mins}m ({w.get('remainingPercent', 100 - used)}% unused) — prioritize before reset!",
            )

    pace_waives_warn = bool(pool_paces) and all(
        info["paceMode"] in ("HAMMER", "PUSH") for info in pool_paces.values()
    )
    if worst_used >= warn_used and not pace_waives_warn:
        pace_hint = f" (pace {ch_pace:.2f}x {ch_pace_mode})" if ch_pace is not None and ch_pace_mode else ""
        return (
            "AMBER_THROTTLE",
            f"Moderate usage ({worst_used}% used{pace_hint}). Reserve for Approve/Reject gates or step down to faster models.",
        )

    rem_pct = 100 - worst_used
    if ch_pace is not None and ch_pace_mode == "HAMMER":
        return (
            "GREEN",
            f"Surplus pace ({ch_pace:.2f}x HAMMER, {rem_pct}% remaining) — prioritize heavy tasks & high/max effort before reset.",
        )
    if ch_pace is not None and ch_pace_mode == "PUSH":
        return (
            "GREEN",
            f"Ahead of pace ({ch_pace:.2f}x PUSH, {rem_pct}% remaining) — surplus headroom for flagship & high effort.",
        )
    if ch_pace is not None and ch_pace_mode == "CONSERVE":
        return (
            "GREEN",
            f"Fast burn ({ch_pace:.2f}x CONSERVE, {rem_pct}% remaining) — burning ahead of clock; step down effort or concurrency.",
        )
    return "GREEN", f"Plenty of headroom ({rem_pct}% remaining). Full flagship & high effort available."


def short_tooltip_window_label(raw: str) -> str:
    s = re.sub(r"(?i)^5h (Session|Window)$", "5h", raw)
    s = re.sub(r"(?i)^Weekly$", "Wk", s)
    s = re.sub(r"(?i)^Monthly( Plan)?$", "Mo", s)
    s = re.sub(r"(?i)^Gemini 5h$", "Gem5h", s)
    s = re.sub(r"(?i)^Gemini Weekly$", "GemWk", s)
    s = re.sub(r"(?i)^Claude/3P 5h$", "3P5h", s)
    s = re.sub(r"(?i)^Claude/3P Weekly$", "3PWk", s)
    return s


def format_pace_short(pace: float) -> str:
    if pace >= 10:
        return f"{int(round(pace))}x"
    rounded = math.floor(pace * 10.0 + 0.5) / 10.0
    return f"{rounded:.1f}x"


def clamp_tooltip(raw: str, max_len: int = 250) -> str:
    return raw if len(raw) <= max_len else (raw[: max_len - 1] + "…")


def select_top_models(models: list[dict[str, Any]], default_model: str | None) -> list[dict[str, Any]]:
    ordered: list[dict[str, Any]] = []
    if default_model:
        for m in models:
            if m.get("id") == default_model:
                ordered.append(m)
                break
    for m in models:
        if m.get("recommended") and m not in ordered:
            ordered.append(m)
    for m in models:
        if m not in ordered:
            ordered.append(m)
    return ordered[:3]


def probe_fleet(force_models: bool = False, refresh_usage: bool = False) -> dict[str, Any]:
    now_ms = int(time.time() * 1000)
    orca_bin = resolve_orca_bin()
    policy = load_merged_policy(now_ms)
    orca_specs, custom_specs = load_merged_providers()
    cli_cache = load_json(MODELS_CACHE_FILE, {})
    usage_cache = load_json(USAGE_CACHE_FILE, {})

    _, inst_out, _ = run_cmd([orca_bin, "agent", "installed", "--json"], timeout=8.0)
    installed_json = parse_json_object(inst_out) if inst_out.strip() else {}
    installed_ids = {
        a["id"]
        for a in (installed_json.get("result", {}).get("agents") or [])
        if isinstance(a, dict) and a.get("id")
    }

    _, acct_out, _ = run_cmd([orca_bin, "account", "list", "--json"], timeout=10.0)
    acct_json = parse_json_object(acct_out) if acct_out.strip() else {}
    acct_res = acct_json.get("result") or {}
    rate_limits = acct_res.get("rateLimits") or {}

    disabled_set = set(policy.get("disabledProviders") or [])
    tripped_map = sanitize_tripped(policy.get("trippedProviders"), now_ms)
    tier_map = sanitize_tiers(policy.get("channelTiers"))
    channels: list[dict[str, Any]] = []

    for spec in orca_specs:
        pid = spec["id"]
        installed = pid in installed_ids
        rl_key = spec.get("rateLimitKey")
        quota_disc = spec.get("quotaDiscovery")
        rl_entry = rate_limits.get(rl_key) if rl_key else None
        quota_expected = bool(rl_key or quota_disc)

        authenticated = False
        plan_type: str | None = None
        status_error: str | None = None
        reset_credits = 0
        windows: list[dict[str, Any]] = []
        default_model: str | None = None
        models: list[dict[str, Any]] = []

        if pid == "antigravity":
            agy_info = acct_res.get("antigravity") or {}
            explicitly_signed_out = agy_info.get("chatAgySignedOut") is True
            reported_install = agy_info.get("agyInstalled") is True
            authenticated = reported_install and not explicitly_signed_out
            if explicitly_signed_out:
                status_error = "Antigravity reports that the CLI is signed out"
            elif not authenticated:
                status_error = "Antigravity account status is unavailable"
            ver = agy_info.get("chatAgyVersion") or "CLI"
            plan_type = f"AGY {ver}".strip()
            if authenticated and quota_disc == "agy-usage":
                windows, usage_err = probe_agy_usage(now_ms)
                if usage_err and not windows:
                    status_error = usage_err
            if authenticated:
                models = parse_agy_models(cli_cache, force_models)
                default_model = next((m["id"] for m in models if m.get("recommended")), None)
        elif pid == "opencode2":
            oc2_bin = resolve_opencode2_bin()
            installed = installed or (oc2_bin is not None)
            authenticated, status_error = probe_opencode2_auth(oc2_bin)
            def_mod, def_eff = parse_opencode2_config_default()
            default_model = def_mod
            plan_type = "CommandCode"
            if authenticated:
                models = parse_opencode2_cmd_models(oc2_bin, cli_cache, force_models, def_mod, def_eff)
                if not default_model and models:
                    default_model = models[0]["id"]
                cmd_bin = find_bin("cmd")
                if quota_disc == "cmd-pty-usage":
                    if cmd_bin:
                        windows, plan_lbl, q_err = probe_cmd_usage(
                            cmd_bin, usage_cache, now_ms, force_refresh=(refresh_usage or force_models)
                        )
                        if plan_lbl:
                            plan_type = plan_lbl
                        if q_err and not windows:
                            status_error = q_err
                    else:
                        status_error = "CLI `cmd` not found for CommandCode `/usage` telemetry"
        elif isinstance(rl_entry, dict):
            authenticated = rl_entry.get("status") == "ok"
            plan_type = rl_entry.get("planType")
            status_error = rl_entry.get("error")
            rc = rl_entry.get("rateLimitResetCredits")
            if isinstance(rc, dict):
                reset_credits = int(rc.get("availableCount") or 0)
            if authenticated:
                windows = extract_windows(rl_entry, now_ms)
                if spec.get("modelDiscovery") == "codex-cache":
                    default_model, models = parse_codex_models()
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

        reserve_floor_val = as_int(policy.get("reserveFloorPercent"), 20, 5, 60)
        windows, ch_pace, ch_pace_mode, pool_paces = compute_channel_pace(windows, reserve_floor_val)
        enabled = pid not in disabled_set
        watermark, recommendation = compute_watermark(
            authenticated,
            enabled,
            windows,
            policy,
            provider_id=pid,
            quota_expected=quota_expected,
            now_ms=now_ms,
        )
        eligible = enabled and watermark in ("GREEN", "HARVEST_SOON", "AMBER_THROTTLE", "UNMETERED")
        note = (policy.get("notes") or {}).get(pid)
        tier = tier_map.get(pid, "standard")

        channels.append(
            {
                "id": pid,
                "name": spec["name"],
                "shortLabel": spec.get("shortLabel") or pid.upper(),
                "source": "orca",
                "installed": installed,
                "authenticated": authenticated,
                "quotaExpected": quota_expected,
                "tier": tier,
                "enabledForOrchestration": eligible,
                "planType": plan_type,
                "statusError": status_error,
                "windows": windows,
                "pace": ch_pace,
                "paceMode": ch_pace_mode,
                "poolPaces": pool_paces,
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
        status_error = None
        hinted_default: str | None = None
        quota_disc = spec.get("quotaDiscovery")
        quota_expected = bool(quota_disc)

        if installed and bin_path:
            auth_cmd = spec.get("authCheckCmd")
            if isinstance(auth_cmd, list) and auth_cmd:
                c, out, err = run_cmd(auth_cmd, timeout=8.0)
                combined = strip_term_control(out + "\n" + err)
                parsed_auth = parse_json_object(out)
                if parsed_auth:
                    authenticated = parsed_auth.get("authenticated") is True
                    if isinstance(parsed_auth.get("model"), str) and parsed_auth["model"].strip():
                        hinted_default = parsed_auth["model"].strip()
                else:
                    pat = spec.get("authSuccessPattern")
                    authenticated = (c == 0) and (not pat or (pat in combined))
                if not authenticated:
                    status_error = combined.strip().splitlines()[-1] if combined.strip() else "Not authenticated"
            else:
                status_error = "No authentication check configured; credentials cannot be verified"
        else:
            status_error = f"CLI `{binary}` not installed"

        windows = []
        plan_type = "CLI"
        if authenticated and bin_path and quota_disc == "cmd-pty-usage":
            windows, plan_lbl, q_err = probe_cmd_usage(
                bin_path, usage_cache, now_ms, force_refresh=(refresh_usage or force_models)
            )
            if plan_lbl:
                plan_type = plan_lbl
            if q_err and not windows:
                status_error = q_err

        default_model, models = (
            parse_custom_cli_models(spec, cli_cache, force_models, hinted_default=hinted_default)
            if authenticated
            else (None, [])
        )
        reserve_floor_val = as_int(policy.get("reserveFloorPercent"), 20, 5, 60)
        windows, ch_pace, ch_pace_mode, pool_paces = compute_channel_pace(windows, reserve_floor_val)
        enabled = pid not in disabled_set
        watermark, recommendation = compute_watermark(
            authenticated,
            enabled,
            windows,
            policy,
            provider_id=pid,
            quota_expected=quota_expected,
            now_ms=now_ms,
        )
        eligible = enabled and watermark in ("GREEN", "HARVEST_SOON", "AMBER_THROTTLE", "UNMETERED")
        note = (policy.get("notes") or {}).get(pid) or spec.get("budgetNote")
        tier = tier_map.get(pid, "standard")

        channels.append(
            {
                "id": pid,
                "name": spec.get("name") or pid,
                "shortLabel": spec.get("shortLabel") or pid.upper(),
                "source": "custom-cli",
                "installed": installed,
                "authenticated": authenticated,
                "quotaExpected": quota_expected,
                "tier": tier,
                "enabledForOrchestration": eligible,
                "planType": plan_type,
                "statusError": status_error,
                "windows": windows,
                "pace": ch_pace,
                "paceMode": ch_pace_mode,
                "poolPaces": pool_paces,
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
    atomic_write_json(USAGE_CACHE_FILE, usage_cache)
    # Enrich only the output snapshot, never the original CLI catalog caches.
    try:
        enrich_catalog(channels, public_catalog(force_models))
    except Exception:
        pass  # An offline or changed public catalog must not stop live quota checks.

    active_channels = [c for c in channels if c["authenticated"]]
    pill_parts: list[str] = []
    worst_tone = "success"
    for c in active_channels:
        if c["id"] in disabled_set:
            continue
        label = c["shortLabel"]
        if c["id"] in tripped_map:
            pill_parts.append(f"{label} !")
        elif c["windows"]:
            rem = min(w["remainingPercent"] for w in c["windows"])
            pill_parts.append(f"{label} {rem}%")
        elif c["watermark"] == "UNMETERED":
            pill_parts.append(f"{label} ✓")
        else:
            pill_parts.append(f"{label} ?")

        if c["watermark"] == "RED_RESERVED":
            worst_tone = "danger"
        elif c["watermark"] in ("AMBER_THROTTLE", "UNKNOWN_QUOTA") and worst_tone != "danger":
            worst_tone = "warning"

    if not pill_parts:
        pill_text = "Quota: Paused / None"
        worst_tone = "neutral"
    else:
        pill_text = " · ".join(pill_parts[:4])

    tooltip_lines = [
        f"{c['shortLabel']}: "
        + (
            "Cooldown"
            if c["id"] in tripped_map
            else (
                (
                    ", ".join(
                        f"{short_tooltip_window_label(str(w['label']))} {w['remainingPercent']}%"
                        for w in c["windows"]
                    )
                    + (
                        f" ({format_pace_short(float(c['pace']))}"
                        + (f" {c['paceMode']}" if c.get("paceMode") != "BALANCED" else "")
                        + ")"
                        if isinstance(c.get("pace"), (int, float)) and c.get("paceMode")
                        else ""
                    )
                )
                if c["windows"]
                else (
                    "Ready"
                    if c["watermark"] == "UNMETERED"
                    else ("Quota telemetry unavailable" if c["watermark"] == "UNKNOWN_QUOTA" else "Paused")
                )
            )
        )
        for c in active_channels
    ]

    raw_tooltip = " | ".join(tooltip_lines) if tooltip_lines else "Click to inspect AI provider quotas"
    state = {
        "schemaVersion": 1,
        "updatedAtMs": now_ms,
        "policy": policy,
        "statusBar": {
            "text": pill_text,
            "tone": worst_tone,
            "tooltip": clamp_tooltip(raw_tooltip),
        },
        "activeCount": len(active_channels),
        "channels": channels,
    }
    atomic_write_json(STATE_FILE, state)
    return state


def format_markdown(state: dict[str, Any]) -> str:
    tier_desc = {
        "abundant": "ABUNDANT · Primary Pool",
        "standard": "STANDARD · Balanced Pool",
        "scarce": "SCARCE · Judge/Harvest Only",
    }
    lines = [
        "### Live Fleet Quota, Models & Effort Snapshot",
        "",
        f"- **Policy**: Reserve floor `{state['policy']['reserveFloorPercent']}%` · Throttle warn `{state['policy']['throttleWarnUsedPercent']}%` · Harvest window `<={state['policy']['nearResetMinutes']}m`",
        "- **Rule**: Fold shared-context work into the current single loop (step down `effort` before spawning workers); offload self-contained bulk/dirty-context subtasks only to `ABUNDANT` / `HAMMER` pools or cross-family `Evaluator` checks.",
        "- **Main chat recovery**: rank supported models by Intelligence and plan headroom across all windows.",
        "",
        "| Channel | Plan / Status | Quota Remaining | Tier, Watermark & Pace | Top Models & Supported Efforts |",
        "| :--- | :--- | :--- | :--- | :--- |",
    ]
    for c in state["channels"]:
        if not c["authenticated"]:
            continue
        if c["windows"]:
            q_str = "<br/>".join(
                f"{w['label']}: **{w['remainingPercent']}%** left (used {w['usedPercent']}%"
                + (f", resets {w['resetDescription']}" if w["resetDescription"] else "")
                + (f", `{w['pace']:.2f}x`" if isinstance(w.get("pace"), (int, float)) else "")
                + ")"
                for w in c["windows"]
            )
        elif c["watermark"] == "UNMETERED":
            q_str = "No % API (eligible per toggle)"
        else:
            q_str = "Telemetry unavailable (excluded from orchestration)"

        rec_models = select_top_models(c["models"], c.get("defaultModel"))
        m_str = "<br/>".join(
            f"`{m['id']}` ({','.join(m.get('efforts') or [])})"
            + (f" · Intelligence {m['intelligence']}" if m.get("intelligence") is not None else "")
            for m in rec_models
        ) or f"efforts: {','.join(c['efforts'])}"
        t_lbl = tier_desc.get(c.get("tier") or "standard", "STANDARD · Balanced Pool")
        pool_paces = c.get("poolPaces") or {}
        if len(pool_paces) > 1:
            pace_str = "<br/>Pace: " + ", ".join(
                f"`{p}` `{info['paceMode']} ({info['pace']:.2f}x)`" for p, info in pool_paces.items()
            )
        elif isinstance(c.get("pace"), (int, float)) and c.get("paceMode"):
            pace_str = f"<br/>Pace: `{c['paceMode']} ({c['pace']:.2f}x)`"
        else:
            pace_str = ""
        note_str = f"<br/>_{c['policyNote']}_" if c.get("policyNote") else ""
        lines.append(
            f"| **{c['name']}** (`{c['id']}`) | `{c['planType'] or 'OK'}` | {q_str} | **{t_lbl}**<br/>`{c['watermark']}`{pace_str}{note_str} | {m_str} |"
        )
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description="Probe AI provider quotas, models, and efforts.")
    parser.add_argument("--quick", action="store_true", help="Use cached CLI model & short-TTL usage caches.")
    parser.add_argument("--refresh-usage", action="store_true", help="Force live refresh of CLI quota usage.")
    parser.add_argument("--force-models", action="store_true", help="Force re-querying all CLI model lists.")
    parser.add_argument(
        "--set-opencode-model",
        metavar="MODEL[#EFFORT]",
        help="Update ~/.config/opencode/opencode.jsonc active model/effort and reload opencode2.",
    )
    parser.add_argument(
        "--set-tier",
        metavar="PROVIDER_ID:TIER",
        help="Set capacity tier (`abundant`, `standard`, or `scarce`) for a provider in user-policy.json.",
    )
    parser.add_argument(
        "--set-note",
        metavar="PROVIDER_ID:NOTE",
        help="Persist a concise empirical routing note for a provider in user-policy.json (empty clears).",
    )
    parser.add_argument("--trip", metavar="PROVIDER_ID", help="Trip circuit-breaker cooldown for a provider.")
    parser.add_argument("--trip-minutes", type=int, default=30, help="Cooldown duration in minutes (default: 30).")
    parser.add_argument("--trip-reason", default="429 usage limit", help="Reason recorded for circuit breaker.")
    parser.add_argument("--clear-trip", metavar="PROVIDER_ID", help="Clear circuit-breaker cooldown for a provider.")
    parser.add_argument("--markdown", action="store_true", help="Print concise Markdown summary table.")
    parser.add_argument("--json", action="store_true", help="Print JSON state to stdout.")
    args = parser.parse_args()

    if args.set_opencode_model:
        set_opencode2_active_model(args.set_opencode_model)
    if args.set_tier:
        if ":" not in args.set_tier:
            raise SystemExit("--set-tier expects PROVIDER_ID:TIER (e.g. codex:scarce)")
        p_id, t_val = args.set_tier.split(":", 1)
        mutate_channel_tier(p_id.strip(), t_val.strip().lower())
    if args.set_note:
        if ":" not in args.set_note:
            raise SystemExit("--set-note expects PROVIDER_ID:NOTE")
        p_id, n_val = args.set_note.split(":", 1)
        mutate_channel_note(p_id.strip(), n_val)
    if args.trip:
        mutate_trip_state(args.trip.strip(), args.trip_minutes, args.trip_reason)
    if args.clear_trip:
        mutate_trip_state(args.clear_trip.strip(), 0, None)

    state = probe_fleet(
        force_models=bool(args.force_models),
        refresh_usage=bool(args.refresh_usage or args.force_models or not args.quick),
    )
    if args.markdown:
        print(format_markdown(state))
    else:
        print(json.dumps(state, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
