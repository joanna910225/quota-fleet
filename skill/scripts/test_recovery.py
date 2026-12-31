import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from skill.scripts import recovery as r


def channel(agent, pools, tier="standard"):
    models = [{"id": name, "defaultEffort": "high", "efforts": ["low", "high"]}
              for name in (["gemini-live", "claude-live"] if agent == r.AGY else [agent + "-live"])]
    return dict(id=agent, source="orca", authenticated=True, installed=True, tier=tier, watermark="GREEN",
                enabledForOrchestration=True, defaultModel=models[0]["id"], models=models,
                windows=[dict(pool=p, remainingPercent=n) for p, n in pools.items()])


class RecoveryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.clock = 10_000_000
        self.fleet = dict(updatedAtMs=self.clock, policy=dict(
            reserveFloorPercent=20, throttleWarnUsedPercent=50, disabledProviders=[]), channels=[
                channel(r.AGY, {"gemini": 0, "3p": 90}),
                channel(r.OC2, {"default": 70}, "abundant"),
                channel("codex", {"default": 99}, "scarce")])
        self.workspace = "repo::/test"
        self.row = dict(worktreeId=self.workspace, hostId="local", orcaSessionId="original", kind="chat",
                        agent=r.AGY, state="working", updatedAt=self.clock)
        self.entries = [dict(kind="message", role="user", text="fix this\ntoken=notpublic")]
        self.log_state = "working"
        self.others = []
        self.sent = []
        self.uncertain = False
        for item in (patch.object(r, "now", lambda: self.clock),
                     patch.object(r, "FLEET", self.root / "fleet.json"),
                     patch.object(r, "fresh_fleet", lambda: self.fleet),
                     patch.object(r, "changed_files", lambda _: " M src/panel.tsx"),
                     patch.object(r, "orca", self.cli)):
            item.start()
            self.addCleanup(item.stop)
        r.save(r.FLEET, self.fleet)

    def cli(self, *args):
        if args[:2] == ("worktree", "show"):
            return dict(worktree=dict(id=self.workspace, hostId="local", identity={"key": "wt2:local:test"}))
        if args[1] == "list":
            return dict(agents=[self.row] + self.others, truncated=False)
        if args[1] == "show":
            return dict(places=[self.row])
        if args[1] == "read":
            result = dict(orcaSessionId=self.row["orcaSessionId"], agent=self.row["agent"],
                          kind=self.row["kind"], entries=self.entries, limited=True)
            if self.log_state:
                result["state"] = self.log_state
            return result
        self.assertEqual(args[1], "launch")
        self.sent.append(args)
        if self.uncertain:
            raise TimeoutError
        sid = "new-" + str(len(self.sent))
        self.row.update(orcaSessionId=sid, state="working", agent=args[args.index("--agent") + 1])
        self.entries = [dict(kind="message", role="user", text=args[args.index("--prompt") + 1])]
        self.log_state = "working"
        return dict(outcome=dict(kind="structured", sessionId=sid), prompt=dict(outcome="journaled"),
                    worktreeId=self.workspace)

    def action(self, action="tick", **kwargs):
        return r.execute(dict(action=action, **kwargs), self.root)

    def watch(self, auto=True):
        choice = self.action("scan", workspace="identity:wt2:local:test")["choices"][0]
        self.view = self.action("watch", pool="gemini" if choice["agent"] == r.AGY else "default", **choice)
        if auto:
            self.view = self.action("auto", id=self.view["id"], enabled=True)
        return self.view

    def quota_failure(self, text="HTTP 429 usage limit exceeded"):
        self.row["state"] = "done"
        # Real failed chats omit read.state, only successful replies get done.
        self.log_state = None
        self.entries.append({"kind": "error", "text": text})
        return self.action()

    def later(self):
        self.clock += 30_000
        return self.action()

    def test_scoped_checkpoint_and_manual(self):
        view = self.watch(False)
        self.assertFalse(view["auto"])
        self.assertEqual(view["target"]["model"], "claude-live")
        path = self.root / (view["id"] + ".json")
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("notpublic", path.read_text())
        with patch.dict(os.environ, ORCA_AGENT_SESSION_ID="original"):
            self.action("note", notes={"tests": "ok", "next": "review"})
        self.assertEqual(r.load(path)["notes"]["tests"], "ok")
        failure = self.quota_failure()
        self.later()
        self.assertFalse(self.sent)
        request = {k: failure[k] for k in ("id", "token", "target")}
        self.action("manual", **request)
        self.assertIn("claude-live", self.sent[0])
        self.assertNotIn("notpublic", str(self.sent))
        with self.assertRaises(r.Refused):
            self.action("manual", **request)
        self.assertEqual(len(self.sent), 1)

    def test_two_hops_follow_receipts_and_never_switch_back(self):
        self.watch()
        self.assertTrue(self.quota_failure()["alert"])
        self.assertFalse(self.sent)
        self.assertEqual(self.later()["hops"], 1)
        self.assertEqual(self.row["agent"], r.AGY)
        self.quota_failure("insufficient_credits")
        second = self.later()
        self.assertFalse(second["auto"])
        self.assertEqual(second["hops"], 2)
        self.assertEqual(self.row["agent"], r.OC2)
        self.assertNotIn("--model", self.sent[-1])
        self.quota_failure()
        self.assertFalse(self.later()["canResume"])
        self.assertEqual(len(self.sent), 2)

    def test_ambiguous_launch_survives_reload(self):
        self.watch()
        self.quota_failure()
        self.uncertain = True
        self.assertTrue(self.later()["alert"])
        self.assertFalse(self.later()["auto"])
        self.assertEqual(len(self.sent), 1)

    def test_resumed_source_cancels_pending_handoff(self):
        self.watch()
        self.quota_failure()
        self.row["state"] = self.log_state = "working"
        self.later()
        self.assertFalse(self.sent)

    def test_new_user_turn_disarms(self):
        self.watch()
        self.entries.append(dict(kind="message", role="user", text="new unrelated request"))
        self.assertFalse(self.quota_failure()["auto"])
        self.later()
        self.assertFalse(self.sent)

    def test_pending_permission_and_other_work_never_launch(self):
        self.watch()
        self.entries.append(dict(kind="approval", pending=True))
        self.assertFalse(self.quota_failure()["canResume"])
        self.later()
        self.assertFalse(self.sent)

    def test_waiting_and_blocked_are_not_failures(self):
        self.watch()
        self.quota_failure()
        for state in ("waiting", "blocked", "working"):
            self.row["state"] = state
            self.assertFalse(self.later()["canResume"])
        self.assertFalse(self.sent)

    def test_never_treat_messages_or_tools_as_quota(self):
        for kind in ("message", "tool"):
            self.assertFalse(r.quota_error([dict(kind=kind, text="429 insufficient credits")]))
        self.watch()
        self.quota_failure("400 invalid request, context length exceeded")
        self.later()
        self.assertFalse(self.sent)

    def test_reprobe_prevents_race(self):
        self.watch()
        self.quota_failure()
        self.fleet["policy"]["disabledProviders"] = [r.AGY]
        self.assertEqual(self.later()["source"], "opencode2/default")
        self.assertNotIn("claude-live", self.sent[0])

    def test_other_active_agent_prevents_duplicate_work(self):
        self.watch()
        self.quota_failure()
        self.others = [dict(state="working")]
        with self.assertRaises(r.Refused):
            self.later()
        self.assertFalse(self.sent)

    def test_excludes_cooldown_and_scarce_unless_manual(self):
        self.fleet["policy"]["trippedProviders"] = {r.AGY: {"untilMs": self.clock + 100_000}}
        excluded = ["opencode2/default"]
        self.assertEqual(r.routes(self.fleet, excluded, True), [])
        self.assertEqual(r.routes(self.fleet, excluded)[0]["agent"], "codex")
        self.clock += 360_000
        self.assertEqual(r.routes(self.fleet, excluded), [])

    def test_disabled_watch_never_runs(self):
        self.watch()
        self.quota_failure()
        self.action("stop", id=self.view["id"])
        self.assertFalse(self.later()["active"])
        self.assertFalse(self.sent)

    def test_manual_requires_same_revision(self):
        view = self.watch(False)
        failure = self.quota_failure()
        self.row["updatedAt"] += 1
        with self.assertRaises(r.Refused):
            self.action("manual", id=view["id"], token=failure["token"], target=failure["target"])
        self.assertFalse(self.sent)

    def test_healthy_sibling_when_other_pool_empty(self):
        self.fleet["channels"][0]["watermark"] = "AMBER_THROTTLE"
        self.assertEqual(r.routes(self.fleet, ["antigravity/gemini"], True)[0]["pool"], "3p")
        self.fleet["channels"][0]["windows"][1]["paceMode"] = "CONSERVE"
        self.assertEqual(r.routes(self.fleet, ["antigravity/gemini"], True)[0]["agent"], r.OC2)

    def test_closed_chat_retains_stop_control_and_last_checkpoint(self):
        view = self.watch()
        path = self.root / (view["id"] + ".json")
        before = path.read_bytes()
        with patch.object(r, "show", side_effect=r.Refused("closed")):
            state = self.action("status")
            self.assertEqual(state["id"], view["id"])
            self.assertEqual(state["message"], "closed")
            self.action("stop", id=state["id"])
        self.assertEqual(path.read_bytes(), before)

    def test_concurrent_tick_refused_and_claim_survives_interruption(self):
        self.watch()
        self.quota_failure()
        with (self.root / "lock").open("a") as lock:
            r.fcntl.flock(lock, r.fcntl.LOCK_EX | r.fcntl.LOCK_NB)
            with self.assertRaises(r.Refused):
                self.later()
        with patch.object(r, "launch_args", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.later()
        self.assertFalse(self.later()["auto"])
        self.assertFalse(self.sent)

    def test_no_auto_for_terminal_or_expired_guard(self):
        self.row["kind"] = "terminal"
        view = self.watch(False)
        self.assertFalse(view["canArm"])
        with self.assertRaises(r.Refused):
            self.action("auto", id=view["id"], enabled=True)
        self.action("stop", id=view["id"])
        self.row["kind"] = "chat"
        self.watch()
        self.clock += 86_400_001
        self.assertFalse(self.quota_failure()["auto"])
        self.assertFalse(self.sent)

    def test_approval_and_running_tool_cannot_be_bypassed_by_host_error(self):
        self.watch()
        self.entries.append({"kind": "tool", "name": "publish", "state": "running"})
        self.assertFalse(self.quota_failure()["canResume"])
        self.later()
        self.assertFalse(self.sent)

    def test_note_requires_the_guarded_session(self):
        self.watch()
        with patch.dict(os.environ, ORCA_AGENT_SESSION_ID="other"):
            self.assertFalse(self.action("is-watched")["watched"])
            with self.assertRaises(r.Refused):
                self.action("note", notes={"goal": "unrelated"})

    def test_dynamic_gemini_to_scarce_codex_and_no_return(self):
        self.fleet["channels"][2]["windows"][0]["paceMode"] = "PUSH"
        r.save(r.FLEET, self.fleet)
        self.assertEqual(self.watch()["target"]["key"], "codex/default")
        self.quota_failure()
        self.assertEqual(self.later()["source"], "codex/default")
        self.assertIn("codex-live", self.sent[0])
        self.fleet["channels"][0]["windows"][0]["remainingPercent"] = 100
        self.assertNotIn("antigravity/gemini", [v["key"] for v in r.routes(
            self.fleet, ["antigravity/gemini", "codex/default"], True)])

    def test_dynamic_codex_to_gemini(self):
        self.row["agent"] = "codex"
        self.fleet["channels"][0]["windows"][0]["remainingPercent"] = 98
        r.save(r.FLEET, self.fleet)
        self.assertEqual(self.watch()["target"]["key"], "antigravity/gemini")
        self.quota_failure()
        self.assertEqual(self.later()["source"], "antigravity/gemini")
        self.assertIn("gemini-live", self.sent[0])

    def test_tightest_window_capacity_and_reset_change_winner(self):
        def best():
            return r.routes(self.fleet, ["antigravity/gemini"], True)[0]["key"]
        codex = self.fleet["channels"][2]
        codex["windows"][0]["paceMode"] = "PUSH"
        codex["windows"].append(dict(label="Weekly", remainingPercent=60, pace=1))
        self.assertEqual(best(), "antigravity/3p")
        self.fleet["policy"]["recoveryCapacity"] = {"codex/default": 2}
        self.assertEqual(best(), "codex/default")
        self.fleet["policy"]["recoveryCapacity"] = {}
        codex["windows"][1]["pace"] = 2
        self.assertEqual(best(), "codex/default")
        codex["windows"][1]["remainingPercent"] = 20
        self.assertEqual(best(), "antigravity/3p")

    def test_scarcity_cooldown_and_conserve_apply_to_every_source(self):
        def candidates(key):
            return [x["key"] for x in r.routes(self.fleet, [key], True)]
        for source in ("antigravity/3p", "opencode2/default"):
            self.assertNotIn("codex/default", candidates(source))
        self.fleet["channels"][2]["windows"][0]["paceMode"] = "CONSERVE"
        self.assertNotIn("codex/default", candidates("antigravity/gemini"))
        self.fleet["channels"][2]["windows"][0]["paceMode"] = "BALANCED"
        self.fleet["policy"]["trippedProviders"] = {"codex": {"untilMs": self.clock + 60_000}}
        self.assertNotIn("codex/default", candidates("antigravity/gemini"))

    def test_dynamic_rechecks_subscription_before_launch(self):
        self.fleet["channels"][2]["windows"][0]["paceMode"] = "PUSH"
        r.save(r.FLEET, self.fleet)
        self.assertEqual(self.watch()["target"]["key"], "codex/default")
        self.quota_failure()
        self.fleet["channels"][2]["windows"][0]["remainingPercent"] = 0
        self.assertEqual(self.later()["source"], "antigravity/3p")
        self.assertNotIn("codex", self.sent[0])

    def test_quality_plan_and_available_quota_change_the_winner(self):
        agy, oc, _ = self.fleet["channels"]
        oc["planType"] = "GOAT Plan · +$0.06"
        agy["models"][1]["intelligence"] = 45
        oc["models"][0].update(intelligence=70, planIncluded=True)
        oc["models"].append(dict(id="not-launchable", intelligence=95, planIncluded=True))

        def choices():
            return [t["model"] for t in r.routes(self.fleet, ["antigravity/gemini"], True)]

        self.assertEqual(choices(), ["opencode2-live", "claude-live"])
        for covered in (False, None):
            oc["models"][0]["planIncluded"] = covered
            self.assertEqual(choices(), ["claude-live"])
        oc["models"][0]["planIncluded"] = True
        oc["windows"][0]["remainingPercent"] = 40
        self.assertEqual(choices(), ["claude-live", "opencode2-live"])
        self.fleet["policy"]["recoveryCapacity"] = {"opencode2/default": 2}
        self.assertEqual(choices(), ["opencode2-live", "claude-live"])
        oc["windows"][0]["paceMode"] = "CONSERVE"
        self.assertEqual(choices(), ["claude-live"])

    def test_selects_best_available_model_per_pool_without_pair_preference(self):
        agy, oc, codex = self.fleet["channels"]
        agy["models"][1]["intelligence"] = 35
        agy["models"].append(dict(id="claude-best", intelligence=65))
        codex["windows"][0]["paceMode"] = "PUSH"
        codex["models"][0]["intelligence"] = 48
        for source in ("antigravity/gemini", "opencode2/default"):
            choices = r.routes(self.fleet, [source], True)
            self.assertEqual([x["model"] for x in choices[:2]], ["claude-best", "codex-live"])
        codex["models"][0]["intelligence"] = 75
        for source in ("antigravity/gemini", "opencode2/default"):
            self.assertEqual(r.routes(self.fleet, [source], True)[0]["model"], "codex-live")

    def test_missing_scores_fall_back_to_headroom_without_inventing_quality(self):
        rows = r.routes(self.fleet, ["antigravity/gemini"], True)
        self.assertEqual([t["model"] for t in rows], ["claude-live", "opencode2-live"])
        self.assertIsNone(rows[0]["intelligence"])
        self.fleet["channels"][1]["models"][0]["intelligence"] = 45
        self.assertEqual(r.routes(self.fleet, ["antigravity/gemini"], True)[0]["model"], "opencode2-live")
