import importlib.util
import pathlib
import unittest

SCRIPT = pathlib.Path(__file__).with_name("probe-fleet.py")
SPEC = importlib.util.spec_from_file_location("probe_fleet", SCRIPT)
probe = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(probe)


class ProbeFleetTests(unittest.TestCase):
    def test_missing_telemetry_is_excluded(self):
        watermark, recommendation = probe.compute_watermark(True, True, [], {})
        self.assertEqual(watermark, "UNKNOWN_QUOTA")
        self.assertIn("excluded", recommendation)

    def test_invalid_policy_and_window_values_do_not_raise(self):
        policy = {"reserveFloorPercent": "not-a-number", "throttleWarnUsedPercent": None}
        watermark, _ = probe.compute_watermark(True, True, [{"usedPercent": 10, "remainingPercent": 90, "minutesUntilReset": None}], policy)
        self.assertEqual(watermark, "GREEN")
        windows = probe.extract_windows({"session": {"usedPercent": "broken"}}, 0)
        self.assertEqual(windows, [])

    def test_json_object_parser_rejects_malformed_and_non_objects(self):
        self.assertEqual(probe.parse_json_object("{bad"), {})
        self.assertEqual(probe.parse_json_object("[]"), {})


if __name__ == "__main__":
    unittest.main()
