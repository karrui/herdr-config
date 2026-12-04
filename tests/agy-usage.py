# Run: python3 tests/agy-usage.py
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
LIMITS = ROOT / "usage/account-limits"
STATUSLINE = ROOT / "usage/agy-statusline"

# What `agy usage --json` prints (1.5.23): a group agy doesn't track yet resets in 1970.
USAGE = {"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": [
    {"name": "Gemini Models", "description": "Models within this group: Gemini 4 Neon, Orchestrator (Neon)", "buckets": [
        {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.75, "reset_time": "2033-05-18T03:33:20Z"},
        {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.5, "reset_time": "2033-05-18T03:33:20Z"}]},
    {"name": "Claude and GPT models", "description": "Models within this group: Claude Opus 5.5", "buckets": [
        {"id": "3p-weekly", "window": "weekly", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"},
        {"id": "3p-5h", "window": "5h", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"}]}]}}}

# A fake agy on PATH that counts its runs.
AGY = '''#!/bin/sh
echo run >> "$HERDR_APP_HOME/runs"
[ -n "$FAIL" ] && exit 1
printf '%s' "$RESPONSE"
'''

# A status line payload from agy 1.5.23, trimmed.
PAYLOAD = {"conversation_id": "c1", "model": {"display_name": "Gemini 4 Neon (Low)", "effort": "low"},
           "context_window": {"total_input_tokens": 17169, "context_window_size": 1048576, "used_percentage": 1.64},
           "cycle_mode": "auto", "plan_tier": "Google AI Pro", "terminal_width": 60}


class AgyTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="herdr-agy-")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        (self.home / "agy").write_text(AGY)
        (self.home / "agy").chmod(0o755)
        self.env = {**os.environ, "HERDR_APP_HOME": str(self.home), "HOME": str(self.home),
                    "PATH": str(self.home) + os.pathsep + os.environ["PATH"], "RESPONSE": json.dumps(USAGE)}

    def limits(self):
        r = subprocess.run([sys.executable, str(LIMITS), "agy"], env=self.env, capture_output=True, text=True, timeout=15)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout) if r.stdout else None

    def test_groups_used_share_and_no_reading_for_1970(self):
        gemini, third = self.limits()["groups"]
        self.assertEqual((gemini["id"], gemini["name"], gemini["five"], gemini["week"]), ("gemini", "Gemini", 50, 25))
        self.assertEqual(gemini["five_reset"], 2000000000)
        self.assertEqual(gemini["models"], ["Gemini 4 Neon", "Orchestrator (Neon)"])
        self.assertEqual((third["id"], third["name"], third["five"], third["week"]), ("3p", "Claude and GPT", None, None))

    def test_cached_for_a_minute_and_kept_when_a_refresh_fails(self):
        first = self.limits()
        self.assertEqual(self.limits(), first)
        self.assertEqual(len((self.home / "runs").read_text().split()), 1)
        cache = self.home / "data/usage/agy-limits.json"
        cache.write_text(json.dumps({"checked": 0, "data": first}))
        self.env["FAIL"] = "1"
        self.assertEqual(self.limits(), first)

    def test_statusline_saves_the_feed_and_redraws_agys_line(self):
        app = self.home / "app"
        (app / "usage").mkdir(parents=True)
        script = app / "usage/agy-statusline"
        script.write_bytes(STATUSLINE.read_bytes())
        script.chmod(0o755)
        r = subprocess.run([str(script)], input=json.dumps(PAYLOAD), env={**self.env, "HC_TERMINAL_ID": "t9"},
                           capture_output=True, text=True, timeout=15)
        self.assertEqual(r.stdout, "\x1b[2m? for shortcuts" + " " * 19 + "auto · Gemini 4 Neon · low\x1b[0m")
        feed = json.loads((app / "usage/agy/t9.json").read_text())
        self.assertEqual((feed["model"], feed["ctx"], feed["ctx_tokens"], feed["ctx_size"]),
                         ("Gemini 4 Neon (Low)", 1.64, 17169, 1048576))


if __name__ == "__main__":
    unittest.main()
