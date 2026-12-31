import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).with_name("probe-fleet.py")
SPEC = importlib.util.spec_from_file_location("probe_fleet", SCRIPT)
probe = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(probe)


class ProbeFleetTests(unittest.TestCase):
    def test_public_scores_use_headers_and_exact_models(self):
        page = """<table><tr><th>Model↕</th><th>Intelligence<span>↕</span></th><th>Input</th></tr>
            <tr><td><a href="/models/example-4-1">Example</a></td><td>42.5</td><td>12</td></tr>
            <tr><td><a href="/models/example-free">Free</a></td><td>—</td><td>5</td></tr>
            <tr><td><a href="/models/invalid">Bad</a></td><td>101</td><td>5</td></tr></table>"""
        scores = probe.public_catalog_rows(page)
        self.assertEqual(scores, {"example-4-1": 42.5, "example-free": None, "invalid": None})
        self.assertEqual(probe.public_catalog_rows(page.replace("Intelligence", "Price")), {})
        models = [dict(id="provider/Example-4.1"), dict(id="provider/example-4.1-fast"),
                  dict(id="provider/example:free")]
        channel = dict(source="orca", id="opencode2", planType="GOAT Plan · +$0.06", models=models)
        probe.enrich_catalog([channel], {"scores": scores, "goat": ["example-4-1", "example-free"]})
        self.assertEqual([m.get("intelligence") for m in models], [42.5, None, None])
        self.assertEqual([m["planIncluded"] for m in models], [True, False, True])

    def test_public_catalog_offline_cache_retries_and_expires(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(probe, "CACHE_DIR", pathlib.Path(tmp)), \
                mock.patch.object(probe, "catalog_page", return_value={"example": 60}) as fetch, \
                mock.patch.object(probe.time, "time", return_value=2_000_000) as clock:
            data = probe.public_catalog()
            self.assertEqual(data["goat"], ["example"])
            self.assertEqual(probe.public_catalog(), data)
            self.assertEqual(fetch.call_count, 2)
            fetch.side_effect = OSError("offline")
            clock.return_value += 86401
            self.assertEqual(probe.public_catalog()["scores"], {"example": 60})
            self.assertEqual(probe.public_catalog()["goat"], ["example"])
            self.assertEqual(fetch.call_count, 3)
            clock.return_value += 7 * 86400
            self.assertEqual(probe.public_catalog(), {})

    def test_missing_telemetry_distinguishes_expected_vs_unmetered(self):
        wm_expected, rec_expected = probe.compute_watermark(
            True, True, [], {}, provider_id="codex", quota_expected=True
        )
        self.assertEqual(wm_expected, "UNKNOWN_QUOTA")
        self.assertIn("excluded", rec_expected)

        wm_unmetered, rec_unmetered = probe.compute_watermark(
            True, True, [], {}, provider_id="local-ollama", quota_expected=False
        )
        self.assertEqual(wm_unmetered, "UNMETERED")
        self.assertIn("eligible", rec_unmetered)

    def test_circuit_breaker_trip_blocks_until_expiry(self):
        now_ms = 1_700_000_000_000
        policy = {
            "trippedProviders": {
                "antigravity": {"untilMs": now_ms + 15 * 60_000, "reason": "429 usage limit"}
            }
        }
        wm, rec = probe.compute_watermark(
            True,
            True,
            [{"usedPercent": 5, "remainingPercent": 95, "minutesUntilReset": 100}],
            policy,
            provider_id="antigravity",
            quota_expected=True,
            now_ms=now_ms,
        )
        self.assertEqual(wm, "RED_RESERVED")
        self.assertIn("429 usage limit", rec)

        wm_after, _ = probe.compute_watermark(
            True,
            True,
            [{"usedPercent": 5, "remainingPercent": 95, "minutesUntilReset": 100}],
            policy,
            provider_id="antigravity",
            quota_expected=True,
            now_ms=now_ms + 16 * 60_000,
        )
        self.assertEqual(wm_after, "GREEN")

    def test_parse_agy_models_supports_tab_and_multi_space_columns(self):
        sample = "\n".join(
            [
                "Fetching available models...",
                "gemini-4-neon-high\tGemini 4 Neon (High)",
                "gemini-4-neon-low\tGemini 4 Neon (Low)",
                "gemini-4-carbon-high\tGemini 4 Carbon (High)",
                "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
                "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
                "gemini-pro-orchestrator\tOrchestrator (Carbon)",
            ]
        )
        models = probe.parse_agy_models_text(sample)
        by_id = {m["id"]: m for m in models}
        self.assertIn("gemini-4-neon", by_id)
        self.assertEqual(by_id["gemini-4-neon"]["efforts"], ["low", "high"])
        self.assertTrue(by_id["gemini-4-carbon"]["recommended"])
        self.assertTrue(by_id["claude-opus-5-5"]["recommended"])
        self.assertEqual(by_id["claude-opus-5-5"]["group"], "Claude / 3P (via AGY)")

    def test_parse_agy_usage_json_and_dual_pool_watermark(self):
        now_ms = 1_796_265_000_000
        payload = {
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "window": "weekly",
                                    "remaining_fraction": 0.99,
                                    "reset_time": "2026-12-10T02:05:34Z",
                                },
                                {
                                    "id": "gemini-5h",
                                    "window": "5h",
                                    "remaining_fraction": 0.15,
                                    "reset_time": "2026-12-03T07:05:34Z",
                                },
                            ],
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-5h",
                                    "window": "5h",
                                    "remaining_fraction": 1.0,
                                    "reset_time": "2026-12-03T07:30:43Z",
                                }
                            ],
                        },
                    ]
                },
            },
        }
        windows, err = probe.parse_agy_usage_json("⠋ Fetching...\n" + json.dumps(payload), now_ms)
        self.assertIsNone(err)
        self.assertEqual([w["key"] for w in windows], ["gemini-5h", "gemini-weekly", "3p-5h"])
        self.assertEqual(windows[0]["remainingPercent"], 15)
        self.assertEqual(windows[2]["remainingPercent"], 100)

        # Gemini sub-pool hit 85% used (15% left <= 20% floor), but 3P sub-pool is 100% left -> AMBER_THROTTLE
        wm, rec = probe.compute_watermark(True, True, windows, {"reserveFloorPercent": 20}, now_ms=now_ms)
        self.assertEqual(wm, "AMBER_THROTTLE")
        self.assertIn("3p (100% left)", rec)

    def test_parse_cmd_usage_text_extracts_goat_plan_and_three_windows(self):
        raw = """
        USAGE Loading… Press Esc to close
        USAGE
        \x1b[1mGOAT Plan\x1b[0m · \x1b[32mactive\x1b[0m
        █░░░░░░░░░ 10% used
        2,881 requests this month · 9 days to renew · Extra Credits: $4.65
        Usage limits
        5-hour  ░░░░░░░░░░ 0% · resets in 4h 57m
        Weekly  ░░░░░░░░░░ 12% · resets in 6d 6h
        Full breakdown at commandcode.ai/user/settings/usage
        Press Esc to close
        """
        windows, plan, err = probe.parse_cmd_usage_text(raw, 1_700_000_000_000)
        self.assertIsNone(err)
        self.assertEqual(plan, "GOAT Plan · +$4.65")
        by_key = {w["key"]: w for w in windows}
        self.assertEqual(by_key["session"]["remainingPercent"], 100)
        self.assertEqual(by_key["session"]["minutesUntilReset"], 297)
        self.assertEqual(by_key["weekly"]["remainingPercent"], 88)
        self.assertEqual(by_key["monthly"]["remainingPercent"], 90)

    def test_parse_opencode2_models_catalog_sorts_default_and_per_model_efforts(self):
        catalog = {
            "rows": [
                {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "efforts": ["low", "high", "max"], "cost": {"output": 10}},
                {"id": "deepseek/deepseek-v4-pro", "name": "DeepSeek V4 Pro", "efforts": ["high", "max"], "cost": {"output": 1.98}},
                {"id": "deepseek/deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash", "efforts": ["max", "low", "high"], "cost": {"output": 0.6}},
            ]
        }
        models = probe.parse_opencode2_models_catalog(catalog, "deepseek/deepseek-v4.1-flash", "high")
        self.assertEqual(models[0]["id"], "deepseek/deepseek-v4.1-flash")
        self.assertEqual(models[0]["efforts"], ["low", "high", "max"])
        self.assertEqual(models[0]["defaultEffort"], "high")
        self.assertEqual(models[1]["id"], "deepseek/deepseek-v4-pro")
        self.assertEqual(models[1]["efforts"], ["high", "max"])

    def test_parse_cmd_usage_without_monthly_bar_does_not_misread_5h_used(self):
        raw = """
        USAGE
        Pay-as-you-go Plan · active
        Usage limits
        5-hour  ██░░░░░░░░ 20% used · resets in 3h 10m
        Weekly  █░░░░░░░░░ 10% used · resets in 4d 2h
        """
        windows, plan, err = probe.parse_cmd_usage_text(raw, 1_700_000_000_000)
        self.assertIsNone(err)
        self.assertEqual(plan, "Pay-as-you-go Plan")
        self.assertEqual([w["key"] for w in windows], ["session", "weekly"])

    def test_mutate_channel_note_sets_and_clears_routing_lesson(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            policy_path = pathlib.Path(tmpdir) / "user-policy.json"
            with mock.patch.object(probe, "USER_POLICY_FILE", policy_path):
                probe.mutate_channel_note("opencode2", "Great at multi-file tests; cap single file at 800 lines.")
                saved = json.loads(policy_path.read_text(encoding="utf-8"))
                self.assertIn("opencode2", saved["notes"])
                probe.mutate_channel_note("opencode2", "   ")
                cleared = json.loads(policy_path.read_text(encoding="utf-8"))
                self.assertNotIn("opencode2", cleared["notes"])

    def test_recovery_capacity_policy_is_strict_and_per_pool(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = pathlib.Path(tmp) / "policy.json"
            with mock.patch.object(probe, "USER_POLICY_FILE", path):
                path.write_text(json.dumps({"globalAutoGuard": "false"}))
                self.assertFalse(probe.load_merged_policy()["globalAutoGuard"])
                path.write_text(json.dumps({"globalAutoGuard": True, "recoveryCapacity": {
                    "antigravity/gemini": 1.25, "codex/default": False, "opencode2/default": -1, "other": 1}}))
                policy = probe.load_merged_policy()
                self.assertTrue(policy["globalAutoGuard"])
                self.assertEqual(policy["recoveryCapacity"], {"antigravity/gemini": 1.25})

    def test_sanitize_tiers_keeps_valid_tiers_only(self):
        cleaned = probe.sanitize_tiers(
            {"codex": "scarce", "antigravity": "abundant", "opencode2": "standard", "bad": "huge"}
        )
        self.assertEqual(cleaned, {"codex": "scarce", "antigravity": "abundant", "opencode2": "standard"})

    def test_invalid_policy_and_window_values_do_not_raise(self):
        policy = {"reserveFloorPercent": "not-a-number", "throttleWarnUsedPercent": None}
        watermark, _ = probe.compute_watermark(
            True, True, [{"usedPercent": 10, "remainingPercent": 90, "minutesUntilReset": None}], policy
        )
        self.assertEqual(watermark, "GREEN")
        windows = probe.extract_windows({"session": {"usedPercent": "broken"}}, 0)
        self.assertEqual(windows, [])

    def test_json_object_parser_rejects_malformed_and_non_objects(self):
        self.assertEqual(probe.parse_json_object("{bad"), {})
        self.assertEqual(probe.parse_json_object("[]"), {})

    def test_burn_pace_hammer_conserve_and_short_window_brake(self):
        # 1. OpenCode 2 GOAT style: 5h untouched (1.02x), Weekly 97% left with 3d 6h left (2.09x HAMMER), Monthly 99% left with 27d left (1.10x)
        wins = [
            {"key": "session", "label": "5h Window", "pool": "default", "usedPercent": 0, "remainingPercent": 100, "minutesUntilReset": 293, "windowMinutes": 300},
            {"key": "weekly", "label": "Weekly", "pool": "default", "usedPercent": 3, "remainingPercent": 97, "minutesUntilReset": 4680, "windowMinutes": 10080},
            {"key": "monthly", "label": "Monthly Plan", "pool": "default", "usedPercent": 1, "remainingPercent": 99, "minutesUntilReset": 38880, "windowMinutes": 43200},
        ]
        _, ch_pace, ch_mode, _ = probe.compute_channel_pace(wins, 20)
        self.assertEqual(ch_mode, "HAMMER")
        self.assertAlmostEqual(ch_pace, 2.09, places=2)

        # 2. Idle 5h near reset (60m left, 100% remaining -> 5.0x) must NOT promote channel to HAMMER when Weekly is 1.00x BALANCED
        idle_short = [
            {"key": "session", "label": "5h Session", "pool": "default", "usedPercent": 0, "remainingPercent": 100, "minutesUntilReset": 60, "windowMinutes": 300},
            {"key": "weekly", "label": "Weekly", "pool": "default", "usedPercent": 0, "remainingPercent": 100, "minutesUntilReset": 10075, "windowMinutes": 10080},
        ]
        _, idle_pace, idle_mode, _ = probe.compute_channel_pace(idle_short, 20)
        self.assertEqual(idle_mode, "BALANCED")
        self.assertAlmostEqual(idle_pace, 1.0, places=2)

        # 3. Fast 5h burn (35% used in first 20m -> 0.70x CONSERVE) acts as brake even when Weekly is 1.58x PUSH
        fast_short = [
            {"key": "session", "label": "5h Session", "pool": "default", "usedPercent": 35, "remainingPercent": 65, "minutesUntilReset": 280, "windowMinutes": 300},
            {"key": "weekly", "label": "Weekly", "pool": "default", "usedPercent": 10, "remainingPercent": 90, "minutesUntilReset": 5760, "windowMinutes": 10080},
        ]
        _, brake_pace, brake_mode, _ = probe.compute_channel_pace(fast_short, 20)
        self.assertEqual(brake_mode, "CONSERVE")
        self.assertAlmostEqual(brake_pace, 0.70, places=2)
        wm_brake, rec_brake = probe.compute_watermark(True, True, fast_short, {"reserveFloorPercent": 20})
        self.assertEqual(wm_brake, "GREEN")
        self.assertIn("CONSERVE", rec_brake)

        # 4. Day-6 surplus (55% used / 45% left with 1d left -> 3.15x HAMMER) waives static 50% AMBER_THROTTLE
        late_surplus = [
            {"key": "weekly", "label": "Weekly", "pool": "default", "usedPercent": 55, "remainingPercent": 45, "minutesUntilReset": 1440, "windowMinutes": 10080},
        ]
        wm_late, rec_late = probe.compute_watermark(
            True, True, late_surplus, {"reserveFloorPercent": 20, "throttleWarnUsedPercent": 50}
        )
        self.assertEqual(wm_late, "GREEN")
        self.assertIn("HAMMER", rec_late)

    def test_format_markdown_includes_fold_rule_and_pace_column(self):
        md = probe.format_markdown(
            {
                "policy": {"reserveFloorPercent": 20, "throttleWarnUsedPercent": 50, "nearResetMinutes": 30},
                "channels": [
                    {
                        "id": "opencode2",
                        "name": "OpenCode 2 · CMD",
                        "authenticated": True,
                        "planType": "GOAT Plan",
                        "windows": [
                            {
                                "label": "Weekly",
                                "usedPercent": 3,
                                "remainingPercent": 97,
                                "resetDescription": "in 3d",
                                "pace": 2.09,
                            }
                        ],
                        "watermark": "GREEN",
                        "tier": "abundant",
                        "pace": 2.09,
                        "paceMode": "HAMMER",
                        "poolPaces": {"default": {"pace": 2.09, "paceMode": "HAMMER"}},
                        "models": [{"id": "deepseek/deepseek-v4.1-flash", "efforts": ["low", "high", "max"], "recommended": True}],
                        "efforts": ["low", "high", "max"],
                    }
                ],
            }
        )
        self.assertIn("Fold shared-context work", md)
        self.assertIn("`HAMMER (2.09x)`", md)

    def test_golden_routing_eval_cases_are_valid_and_aligned(self):
        eval_file = SCRIPT.resolve().parents[1] / "evals" / "routing-cases.json"
        data = json.loads(eval_file.read_text(encoding="utf-8"))
        cases = data.get("cases") or []
        self.assertGreaterEqual(len(cases), 8)
        valid_decisions = {
            "FOLD_SINGLE_LOOP",
            "SPAWN_WORKERS",
            "SWITCH_SUBPOOL",
            "EXCLUDE_CHANNEL",
            "THROTTLE_CONSERVE",
            "CHECKPOINT_AND_WARN",
        }
        seen_ids = set()
        for case in cases:
            cid = case.get("id")
            self.assertTrue(isinstance(cid, str) and cid)
            self.assertNotIn(cid, seen_ids)
            seen_ids.add(cid)
            self.assertIn(case.get("expectedDecision"), valid_decisions)
            self.assertTrue(case.get("rationale"))
            for ch_state in (case.get("fleetState") or {}).values():
                if "tier" in ch_state:
                    self.assertIn(ch_state["tier"], probe.VALID_TIERS)
                if "paceMode" in ch_state:
                    self.assertIn(ch_state["paceMode"], ("HAMMER", "PUSH", "BALANCED", "CONSERVE"))


if __name__ == "__main__":
    unittest.main()
