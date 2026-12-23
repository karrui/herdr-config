# Run: python3 tests/parking.py
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / "mods/parking/bin/herdr-park"
# A helper (t2) started by a lead (t1), whose space's name has a slash in it.
HC = """#!/bin/sh
case "$2" in
  t2) echo '{"address":"t2","name":"reviewer","parent":"t1","labels":{},"status":{"app":"codex"},"foreground":{"cwd":"/work"}}' ;;
  t1) echo '{"address":"t1","parent":null,"labels":{"where":"api / v2 / Claude Code","herdr.chat":"p9"},"status":{"app":"claude-code"}}' ;;
  *) exit 1 ;;
esac
"""


class ParkTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        (self.home / "bin").mkdir()
        (self.home / "bin/hc").write_text(HC)
        (self.home / "bin/hc").chmod(0o755)
        for d in ("repo", "other"):
            subprocess.run(["git", "init", "-q", str(self.home / d)], check=True)
        self.env = {**os.environ, "HOME": str(self.home), "PATH": f"{self.home}/bin:{os.environ['PATH']}",
                    "HC_TERMINAL_ID": "t2", "CLAUDE_CODE_SESSION_ID": "lead", "CODEX_THREAD_ID": "helper"}

    def park(self, *args, cwd="repo", ok=True):
        r = subprocess.run([str(CLI), *args, "--json"], cwd=self.home / cwd, env=self.env, capture_output=True, text=True)
        self.assertEqual(r.returncode == 0, ok, r.stderr + r.stdout)
        return json.loads(r.stdout)

    def test_a_helper_records_who_to_answer_and_its_own_session(self):
        x = self.park("question", "Which\x1b[201~ limit?")
        self.assertEqual(x["text"], "Which[201~ limit?")
        self.assertEqual(x["chain"], [{"terminal": "t2", "chat": None}, {"terminal": "t1", "chat": "p9"}])
        self.assertEqual((x["space"], x["name"], x["app"], x["session"], x["cwd"]), ("api / v2", "reviewer", "codex", "helper", "/work"))

    def test_list_is_this_repos_open_items_and_the_same_item_is_kept_once(self):
        a = self.park("question", "One?")
        self.assertEqual(self.park("question", "One?")["id"], a["id"])
        b = self.park("todo", "Two", cwd="other")
        self.assertEqual([x["id"] for x in self.park("list")], [a["id"]])
        self.assertEqual([x["id"] for x in self.park("list", "--all")], [a["id"], b["id"]])
        self.park("done", a["id"])
        self.assertEqual(self.park("list"), [])

    def test_an_unsent_reply_stays_open_until_it_is_sent(self):
        a = self.park("question", "One?")["id"]
        self.park("reply", a, "--text=-- yes\nplease")
        self.assertEqual(self.park("list")[0]["reply"], "-- yes\nplease")
        self.park("sent", a)
        self.assertEqual(self.park("list"), [])
        self.park("reopen", a)
        self.assertNotIn("reply", self.park("list")[0])

    def test_items_done_two_weeks_ago_go_and_bad_input_changes_nothing(self):
        a = self.park("question", "Old?")["id"]
        self.park("done", a)
        f = self.home / ".herdr/parked/parked.json"
        d = json.loads(f.read_text())
        d["items"][0]["done_at"] -= 15 * 86400 * 1000
        f.write_text(json.dumps(d))
        self.park("todo", "New")
        self.assertEqual([x["text"] for x in json.loads(f.read_text())["items"]], ["New"])
        before = f.read_text()
        for bad in (["todo", " "], ["todo", "x" * 1001], ["done", "p000000"]):
            self.assertIn("error", self.park(*bad, ok=False))
        self.assertEqual(f.read_text(), before)

    def test_agents_parking_at_once_lose_nothing(self):
        ps = [subprocess.Popen([str(CLI), "todo", f"Item {i}"], cwd=self.home / "repo", env=self.env, stdout=subprocess.DEVNULL) for i in range(12)]
        self.assertEqual([p.wait() for p in ps], [0] * 12)
        self.assertEqual(len(self.park("list")), 12)


if __name__ == "__main__":
    unittest.main()
