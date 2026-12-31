import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from skill.scripts import recovery as r
from skill.scripts.test_recovery import channel


class GlobalGuardTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.time = 100000000
        self.rows = {}
        self.logs = {}
        self.calls = []
        self.launched = []
        self.truncated = False
        self.fleet = dict(updatedAtMs=self.time, policy=dict(
            reserveFloorPercent=20, throttleWarnUsedPercent=50, disabledProviders=[]), channels=[
                channel(r.AGY, {"gemini": 95, "3p": 70}),
                channel(r.OC2, {"default": 75}, "abundant"),
                channel("codex", {"default": 90}, "scarce")])
        for item in (patch.object(r, "USER_POLICY", self.root / "policy.json"),
                     patch.object(r, "now", lambda: self.time),
                     patch.object(r, "FLEET", self.root / "fleet.json"),
                     patch.object(r, "fresh_fleet", lambda: self.fleet),
                     patch.object(r, "changed_files", lambda _: ""),
                     patch.object(r, "orca", self.cli)):
            item.start()
            self.addCleanup(item.stop)
        r.save(r.FLEET, self.fleet)
        self.enable()

    def enable(self):
        r.save(r.USER_POLICY, dict(globalAutoGuard=True, globalGuardSince=self.time))

    def add(self, sid, agent="codex", **opts):
        self.rows[sid] = dict(worktreeId="repo::/" + sid, hostId="local", orcaSessionId=sid,
                              agent=agent, kind="chat", state="working", updatedAt=self.time,
                              paneKey="structured-agent-session-" + sid)
        self.rows[sid].update(opts)
        self.logs[sid] = [dict(kind="message", role="user", text="Task " + sid)]

    def cli(self, *args):
        self.calls.append(args)
        if args[:2] == ("worktree", "ps"):
            return dict(truncated=self.truncated, totalCount=len(self.rows), worktrees=[
                dict(workspaceKind="git", hostId=a["hostId"], worktreeId=a["worktreeId"],
                     address=dict(worktree="identity:wt2:local:" + a["worktreeId"].split("/")[-1]),
                     agents=[dict(a, agentType=a["agent"])]) for a in self.rows.values()])
        if args[:2] == ("worktree", "show"):
            selector = args[-1]
            return dict(worktree=dict(id="repo::/" + selector.split(":")[-1], hostId="local",
                                      identity={"key": selector[len("identity:"):]}))
        if args[1] == "list":
            return dict(truncated=False, agents=[a for a in self.rows.values() if "id:" + a["worktreeId"] == args[-1]])
        if args[1] == "launch":
            self.launched.append(args)
            sid = "new" + str(len(self.launched))
            workspace = args[args.index("--worktree")+1][3:]
            self.add(sid, args[args.index("--agent")+1], worktreeId=workspace)
            self.logs[sid][0]["text"] = args[args.index("--prompt")+1]
            return dict(outcome=dict(kind="structured", sessionId=sid), prompt=dict(outcome="journaled"),
                        worktreeId=workspace)
        sid = args[2].split(":")[-1]
        a = self.rows[sid]
        if args[1] == "show":
            return dict(places=[a])
        self.assertEqual(args[1], "read")
        return dict(orcaSessionId=sid, agent=a["agent"], kind=a["kind"], state=a["state"], entries=self.logs[sid])

    def sweep(self, **kw):
        return r.execute({"action":"sweep", **kw}, self.root)["sessions"]

    def quota_failure(self, sid):
        self.rows[sid]["state"] = "done"
        self.logs[sid].append(dict(kind="error", text="usage limit exceeded"))

    def test_off_never_invokes_orca(self):
        self.add("a")
        r.save(r.USER_POLICY, {"globalAutoGuard": False})
        self.assertFalse(self.sweep())
        self.assertFalse(self.calls)

    def test_existing_new_and_multiple_sessions_isolated(self):
        self.add("a")
        self.add("b", state="done")
        first, = self.sweep()
        self.assertTrue(first["auto"])
        self.rows["b"]["state"] = "working"
        self.add("c", r.AGY)
        active = {v["sid"]: v for v in self.sweep()}
        self.assertEqual(set(active), {"a","b","c"})
        self.assertEqual(active["a"]["id"], first["id"])
        self.assertEqual(active["c"]["source"], "antigravity/unknown")
        self.assertNotEqual(active["c"]["target"]["agent"], r.AGY)
        for sid, v in active.items():
            self.assertTrue(v["auto"])
            self.assertEqual(r.load(self.root / (v["id"]+".json"))["goal"], "Task " + sid)
        with patch.dict(os.environ, ORCA_AGENT_SESSION_ID="b"):
            self.assertTrue(r.execute({"action":"is-watched"}, self.root)["watched"])
            r.execute({"action":"note","notes":{"tests":"verified B"}}, self.root)
            self.assertEqual(r.load(self.root / (active["b"]["id"]+".json"))["notes"]["tests"], "verified B")

    def test_excludes_children_terminals_remote_and_manual(self):
        self.add("worker", parentPaneKey="p")
        self.add("terminal", paneKey="term")
        self.add("remote", hostId="ssh")
        self.add("manual")
        r.save(self.root / "watch.json", {"sid":"manual", "auto":False})
        self.assertFalse(self.sweep())
        self.assertEqual(self.calls, [("worktree","ps")])

    def test_individual_pause_survives_reload_until_done(self):
        self.add("a")
        first, = self.sweep()
        self.assertFalse(self.sweep(action="pause-global", id=first["id"]))
        self.assertFalse(self.sweep())
        self.rows["a"]["state"] = "done"
        self.assertFalse(self.sweep())
        self.rows["a"]["state"] = "working"
        fresh, = self.sweep()
        self.assertNotEqual(first["id"], fresh["id"])
        self.assertTrue(fresh["auto"])

    def test_disabled_then_reenabled_cannot_take_over_old_failure(self):
        self.add("a")
        self.sweep()
        self.quota_failure("a")
        self.sweep()
        r.save(r.USER_POLICY, {"globalAutoGuard": False})
        self.time += 30000
        self.assertFalse(self.sweep())
        self.enable()
        self.assertFalse(self.sweep())
        self.assertFalse(self.launched)

    def test_failover_reuses_successor_once(self):
        self.add("a")
        self.sweep()
        self.quota_failure("a")
        self.sweep()
        self.assertFalse(self.launched)
        self.time += 30000
        second, = self.sweep()
        self.assertEqual(second["sid"], "new1")
        self.assertEqual(second["hops"], 1)
        again, = self.sweep()
        self.assertEqual(again["id"], second["id"])
        self.assertEqual(again["hops"], 1)
        self.assertEqual(len(self.launched), 1)

    def test_disabling_during_probe_stops_launch(self):
        self.add("a")
        self.sweep()
        self.quota_failure("a")
        self.sweep()
        self.time += 30000
        def disable():
            r.save(r.USER_POLICY, {"globalAutoGuard": False})
            return self.fleet
        with patch.object(r, "fresh_fleet", disable):
            self.sweep()
        self.assertFalse(self.launched)

    def test_waiting_and_success_never_trigger_launch(self):
        self.add("a")
        self.sweep()
        self.rows["a"]["state"] = "waiting"
        self.assertFalse(self.sweep()[0]["auto"])
        self.rows["a"]["state"] = "working"
        self.assertTrue(self.sweep()[0]["auto"])
        self.rows["a"]["state"] = "done"
        self.assertFalse(self.sweep())
        self.assertFalse(self.launched)

    def test_orphan_successor_cannot_restart_chain(self):
        self.add("orphan")
        self.logs["orphan"][0]["text"] = r.resume_prompt("/tmp/previous.json")
        self.assertFalse(self.sweep())
        self.quota_failure("orphan")
        self.assertFalse(self.sweep())
        self.assertFalse(self.launched)

    def test_truncated_or_ambiguous_workspace_aborts_discovery(self):
        self.add("a")
        self.truncated = True
        with self.assertRaises(r.Refused):
            self.sweep()
        self.assertFalse(self.launched)
