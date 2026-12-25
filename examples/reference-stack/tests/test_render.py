from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
RENDER = ROOT / "render.py"


class ReferenceStackRendererTest(unittest.TestCase):
    def synthetic_configuration(self, root: Path) -> Path:
        secrets = root / "secrets"
        secrets.mkdir(mode=0o700)
        values = {
            "databasePooledFile": "postgresql://ep-synthetic-pooler.localhost/job_seeker?sslmode=require",
            "databaseDirectFile": "postgresql://ep-synthetic.localhost/job_seeker?sslmode=require",
            "authPasswordHashFile": "$2b$12$" + "x" * 53,
            "sessionSecretFile": "s" * 64,
            "ownerMcpTokenFile": "o" * 64,
            "workerTokenFile": "w" * 64,
            "schedulerTokenFile": "q" * 64,
            "webPushPublicKeyFile": "B" + "p" * 86,
            "webPushPrivateKeyFile": "k" * 43,
        }
        config = json.loads((ROOT / "stack.example.json").read_text(encoding="utf-8"))
        output = root / "generated"
        config["worker"]["environmentFile"] = str(output / "worker.env")
        config["worker"]["schedulerEnvironmentFile"] = str(output / "scheduler.env")
        config["worker"]["clockScript"] = str(output / "job_seeker_clock.py")
        for name, value in values.items():
            path = secrets / name
            path.write_text(value + "\n", encoding="utf-8")
            os.chmod(path, 0o600)
            config["secrets"][name] = str(path)
        path = root / "stack.json"
        path.write_text(json.dumps(config, indent=2), encoding="utf-8")
        os.chmod(path, 0o600)
        return path

    def run_renderer(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(RENDER), *args],
            check=False,
            capture_output=True,
            text=True,
        )

    def test_default_is_write_free(self):
        result = self.run_renderer("--config", str(ROOT / "stack.example.json"))
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["mode"], "dry-run")
        self.assertFalse(report["secretFilesRead"])

    def test_write_and_generated_check_use_protected_files(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config = self.synthetic_configuration(root)
            output = root / "generated"
            rendered = self.run_renderer("--config", str(config), "--write", "--output", str(output))
            self.assertEqual(rendered.returncode, 0, rendered.stderr)
            for path in output.iterdir():
                mode = stat.S_IMODE(path.stat().st_mode)
                self.assertIn(mode, {0o600, 0o700}, path.name)
                self.assertFalse(path.is_symlink())
            checked = self.run_renderer("--check-generated", str(output))
            self.assertEqual(checked.returncode, 0, checked.stderr)
            report = json.loads(checked.stdout)
            self.assertEqual(report["status"], "passed")
            self.assertFalse(report["secretValuesPrinted"])
            app = (output / "app.env").read_text(encoding="utf-8")
            self.assertIn("COMPASS_WORKERS_JSON=", app)
            self.assertIn("WEB_PUSH_VAPID_PUBLIC_KEY=", app)
            self.assertIn("WEB_PUSH_CONTACT='https://jobs.example.net'", app)
            self.assertNotIn("REPLACE_ME", app)
            profile = (output / "hermes-profile.yaml").read_text(encoding="utf-8")
            self.assertIn("${COMPASS_TASK_TOKEN}", profile)
            native = json.loads((output / "native-job.json").read_text(encoding="utf-8"))
            self.assertTrue(native["no_agent"])
            self.assertFalse(native["enabled"])
            compiled = subprocess.run(
                [sys.executable, "-m", "py_compile", str(output / "job_seeker_clock.py")],
                check=False, capture_output=True, text=True,
            )
            self.assertEqual(compiled.returncode, 0, compiled.stderr)
            worker_env = output / "worker.env"
            scheduler_env = output / "scheduler.env"
            worker_env.write_text(
                worker_env.read_text(encoding="utf-8").replace(
                    "/var/lib/job-seeker/secrets/worker-token",
                    str(root / "secrets" / "workerTokenFile"),
                ), encoding="utf-8",
            )
            scheduler_env.write_text(
                scheduler_env.read_text(encoding="utf-8").replace(
                    "/var/lib/job-seeker/secrets/scheduler-token",
                    str(root / "secrets" / "schedulerTokenFile"),
                ), encoding="utf-8",
            )
            clock_script = output / "job_seeker_clock.py"
            clock_script.write_text(
                clock_script.read_text(encoding="utf-8").replace(
                    "/run/job-seeker/clock.lock", str(root / "clock.lock")
                ),
                encoding="utf-8",
            )
            checked_clock = subprocess.run(
                [sys.executable, str(clock_script), "--check-config"],
                check=False, capture_output=True, text=True,
                env={**os.environ, "PYTHONPATH": str(ROOT.parent.parent)},
            )
            self.assertEqual(checked_clock.returncode, 0, checked_clock.stderr)
            self.assertEqual(json.loads(checked_clock.stdout)["taskFlow"], "not_tested")

            # Exercise the generated clock's real orchestration path with an
            # empty-queue worker fixture. The fake adapter never starts Hermes,
            # so this proves the wrapper reaches bounded drain without a model.
            fake = root / "fake" / "scripts" / "compass_worker"
            fake.mkdir(parents=True)
            (fake / "__init__.py").write_text(
                '__version__ = "0.1.0"\nPROTOCOL_VERSION = 1\n', encoding="utf-8"
            )
            (fake / "client.py").write_text(
                "class CompassClient:\n"
                "    def __init__(self, *args, **kwargs): pass\n"
                "    def schedule_tick(self): return {'created': 0}\n",
                encoding="utf-8",
            )
            (fake / "browser.py").write_text(
                "def with_linkedin_signin(kinds, environment=None): return tuple(kinds)\n",
                encoding="utf-8",
            )
            (fake / "hermes.py").write_text(
                "class HermesKanbanAdapter:\n"
                "    def __init__(self, *args, **kwargs): pass\n"
                "    def check(self): return None\n",
                encoding="utf-8",
            )
            (fake / "linkedin.py").write_text(
                "class SearchRoutingAdapter:\n"
                "    def __init__(self, *args, **kwargs): pass\n",
                encoding="utf-8",
            )
            (fake / "runner.py").write_text(
                "class WorkerRunner:\n"
                "    def __init__(self, *args, **kwargs): self.seen = False\n"
                "    def request_stop(self, number): pass\n"
                "    def run(self, *, drain, max_runtime_seconds):\n"
                "        assert drain and max_runtime_seconds == 1800\n"
                "        self.seen = True\n"
                "        return 0\n"
                "    def shutdown_diagnostics(self):\n"
                "        return {'emptyQueueFixture': self.seen, 'modelCalls': 0}\n",
                encoding="utf-8",
            )
            (fake.parent / "__init__.py").write_text("", encoding="utf-8")
            invoked_clock = subprocess.run(
                [sys.executable, str(clock_script)],
                check=False, capture_output=True, text=True,
                env={**os.environ, "PYTHONPATH": str(root / "fake")},
            )
            self.assertEqual(invoked_clock.returncode, 0, invoked_clock.stderr)
            lines = [json.loads(line) for line in invoked_clock.stdout.splitlines()]
            self.assertEqual(lines[0], {"scheduleTasksCreated": 0})
            self.assertEqual(lines[1]["shutdown"]["modelCalls"], 0)
            self.assertTrue(lines[1]["shutdown"]["emptyQueueFixture"])

    def test_linkedin_needs_the_users_country_and_never_blocks_media(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config_path = self.synthetic_configuration(root)
            config = json.loads(config_path.read_text(encoding="utf-8"))
            browser_key = root / "secrets" / "browser-use-api-key"
            browser_key.write_text("synthetic-browser-key\n", encoding="utf-8")
            os.chmod(browser_key, 0o600)
            config["linkedin"].update({"enabled": True, "browserUseApiKeyFile": str(browser_key), "blockMedia": True})
            output = root / "generated"
            # No default and no direct connection: an enabled stack without the country is refused.
            for country in ("replace-with-the-users-two-letter-country-code", "direct", "ZZ", "zzz"):
                config["linkedin"]["proxyCountry"] = country
                config_path.write_text(json.dumps(config), encoding="utf-8")
                refused = self.run_renderer("--config", str(config_path), "--write", "--output", str(output))
                self.assertNotEqual(refused.returncode, 0, country)
                self.assertIn("two-letter code of the user's own country", refused.stderr)
                self.assertFalse(output.exists())
            config["linkedin"]["proxyCountry"] = "zz"
            config_path.write_text(json.dumps(config), encoding="utf-8")
            rendered = self.run_renderer("--config", str(config_path), "--write", "--output", str(output))
            self.assertEqual(rendered.returncode, 0, rendered.stderr)
            worker = (output / "worker.env").read_text(encoding="utf-8")
            self.assertIn("COMPASS_LINKEDIN_PROXY_COUNTRY=zz", worker.replace("'", ""))
            # Pages are loaded whole: the old media-blocking switch is accepted, reported and not rendered.
            self.assertNotIn("BLOCK_MEDIA", worker)
            self.assertTrue(any("blockMedia is no longer used" in warning for warning in json.loads(rendered.stdout)["warnings"]))

    # Runs a rendered clock with the real worker package. Only the network and
    # Hermes are replaced; the kinds the clock claims with are the real ones.
    CLAIM_PROBE = """
import importlib.util, json, sys
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location("rendered_clock", sys.argv[1])
clock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(clock)
claims = []


class Client:
    def __init__(self, app_url, token, **options):
        if "task_kinds" in options:
            claims.append(list(options["task_kinds"]))

    def schedule_tick(self):
        return {"created": 0}


runner = MagicMock()
runner.return_value.run.return_value = 0
runner.return_value.shutdown_diagnostics.return_value = {}
with patch("scripts.compass_worker.client.CompassClient", Client), \\
        patch("scripts.compass_worker.hermes.HermesKanbanAdapter", MagicMock()), \\
        patch("scripts.compass_worker.linkedin.SearchRoutingAdapter", MagicMock()), \\
        patch("scripts.compass_worker.runner.WorkerRunner", runner):
    code = clock.run_clock()
print(json.dumps({"claims": claims, "exit": code}))
"""

    def claimed_kinds(self, *, linkedin: bool, kinds: list[str] | None = None) -> list[str]:
        """Renders a stack and returns the task kinds its clock claims work with."""
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config_path = self.synthetic_configuration(root)
            config = json.loads(config_path.read_text(encoding="utf-8"))
            if kinds is not None:
                config["worker"]["taskKinds"] = kinds
            if linkedin:
                browser_key = root / "secrets" / "browser-use-api-key"
                browser_key.write_text("synthetic-browser-key\n", encoding="utf-8")
                os.chmod(browser_key, 0o600)
                config["linkedin"].update({"enabled": True, "browserUseApiKeyFile": str(browser_key),
                                           "profileId": "synthetic-profile", "proxyCountry": "zz"})
            config_path.write_text(json.dumps(config), encoding="utf-8")
            output = root / "generated"
            rendered = self.run_renderer("--config", str(config_path), "--write", "--output", str(output))
            self.assertEqual(rendered.returncode, 0, rendered.stderr)
            for name, runtime, local in (("worker.env", "worker-token", "workerTokenFile"),
                                         ("scheduler.env", "scheduler-token", "schedulerTokenFile")):
                path = output / name
                path.write_text(path.read_text(encoding="utf-8").replace(
                    f"/var/lib/job-seeker/secrets/{runtime}", str(root / "secrets" / local)), encoding="utf-8")
            probe = root / "claim_probe.py"
            probe.write_text(self.CLAIM_PROBE, encoding="utf-8")
            ran = subprocess.run(
                [sys.executable, str(probe), str(output / "job_seeker_clock.py")],
                check=False, capture_output=True, text=True,
                env={**os.environ, "PYTHONPATH": str(ROOT.parent.parent)},
            )
            self.assertEqual(ran.returncode, 0, ran.stderr)
            report = json.loads(ran.stdout.splitlines()[-1])
            self.assertEqual(report["exit"], 0)
            # One claiming client, and it names its kinds.
            self.assertEqual(len(report["claims"]), 1)
            return report["claims"][0]

    def test_a_rendered_worker_with_linkedin_claims_the_owners_sign_in(self):
        listed = ["question", "cv_tailor", "search", "linkedin_evaluate"]
        # The stack file as shipped lists no sign-in kind. With LinkedIn enabled
        # the worker claims it anyway, or Connect LinkedIn would never be picked up.
        self.assertEqual(self.claimed_kinds(linkedin=True), [*listed, "linkedin_signin"])
        # Without a LinkedIn browser it must not: it could not open the sign-in.
        self.assertEqual(self.claimed_kinds(linkedin=False), listed)
        # A worker that runs no searches is not the one that reads LinkedIn.
        self.assertEqual(self.claimed_kinds(linkedin=True, kinds=["question", "cv_tailor"]), ["question", "cv_tailor"])
        # Naming the kind in the stack file is allowed and changes nothing.
        self.assertEqual(self.claimed_kinds(linkedin=True, kinds=[*listed, "linkedin_signin"]),
                         [*listed, "linkedin_signin"])

    def test_the_rendered_clock_claims_with_the_same_rule_as_the_worker_command(self):
        sys.path.insert(0, str(ROOT.parent.parent))
        try:
            from scripts.compass_worker import __main__ as worker_main
        finally:
            sys.path.pop(0)
        browser = {"BROWSER_USE_API_KEY": "synthetic-browser-key", "COMPASS_LINKEDIN_PROFILE_ID": "synthetic-profile"}
        for linkedin in (True, False):
            for kinds in (["question", "cv_tailor", "search", "linkedin_evaluate"], ["search"], ["question"]):
                with self.subTest(linkedin=linkedin, kinds=kinds):
                    with patch.dict(os.environ, browser if linkedin else {}, clear=True):
                        expected = list(worker_main._with_signin(tuple(kinds)))
                    self.assertEqual(self.claimed_kinds(linkedin=linkedin, kinds=kinds), expected)

    def test_a_stack_without_linkedin_may_not_name_the_sign_in_kind(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config_path = self.synthetic_configuration(root)
            config = json.loads(config_path.read_text(encoding="utf-8"))
            config["worker"]["taskKinds"] = ["search", "linkedin_signin"]
            config_path.write_text(json.dumps(config), encoding="utf-8")
            refused = self.run_renderer("--config", str(config_path))
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn("linkedin_signin only when linkedin.enabled", refused.stderr)

    def test_write_rejects_permissive_secret_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            config_path = self.synthetic_configuration(root)
            config = json.loads(config_path.read_text(encoding="utf-8"))
            worker = Path(config["secrets"]["workerTokenFile"])
            os.chmod(worker, 0o644)
            result = self.run_renderer(
                "--config", str(config_path),
                "--write", "--output", str(root / "generated"),
            )
            self.assertNotEqual(result.returncode, 0)
            report = json.loads(result.stderr)
            self.assertEqual(report["status"], "failed")
            self.assertFalse(report["secretValuesPrinted"])


if __name__ == "__main__":
    unittest.main()
