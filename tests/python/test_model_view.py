"""What a model is shown of a search's sources, in each worker route."""

from __future__ import annotations

import copy
import json
import re
import sys
import unittest

from scripts.compass_worker.api import DirectApiAdapter
from scripts.compass_worker.client import TaskClaim
from scripts.compass_worker.codex import CodexAdapter
from scripts.compass_worker.hermes import HermesKanbanAdapter
from scripts.compass_worker.linkedin import SearchRoutingAdapter
from scripts.compass_worker.model_view import LINKEDIN_INACTIVE_INSTRUCTION, model_checkpoint, model_payload
from scripts.compass_worker.runner import AdapterResult
from tests.python.test_api_adapter import Control as ApiControl
from tests.python.test_api_adapter import Mcp as ApiMcp
from tests.python.test_api_adapter import Transport as ApiTransport
from tests.python.test_hermes_adapter import FakeControl as HermesControl
from tests.python.test_hermes_adapter import ScriptedHermes

COLLECTION_SENTENCE = "For LinkedIn collection, use only the configured signed-in browser connector."


def search_claim(payload: dict, *, checkpoint: dict | None = None, attempt: int = 2) -> TaskClaim:
    return TaskClaim(
        task={
            "id": "task-synthetic", "kind": "search", "executor": "codex",
            "attemptCount": attempt, "payload": payload, "checkpoint": checkpoint or {},
        },
        claim_token="attempt-token", lease_expires_at=None, heartbeat_interval_seconds=30,
    )


def payload_with(sources: list[str], **extra) -> dict:
    return {
        "candidateId": "candidate-synthetic",
        "sources": list(sources),
        "budgets": {"maxPages": 10, "maxDetailFetches": 30, "maxDurationSeconds": 1200},
        "execution": {"executor": "codex", "sources": list(sources), "maxPages": 10},
        **extra,
    }


# LinkedIn asked for but not connected: the claim admits only the public source.
SKIPPED = payload_with(["public"], requestedSources=["linkedin", "public"], linkedinSkipped="not_connected")
# LinkedIn asked for and connected, and a model reads it itself.
ACTIVE = payload_with(
    ["linkedin", "public"], requestedSources=["linkedin", "public"],
    linkedinAccount={"expectedName": "Synthetic Owner", "connectedAt": "2030-01-01T00:00:00Z"},
)
# LinkedIn never asked for: the claim leaves the payload as it was queued.
ABSENT = payload_with(["public"])
# A LinkedIn stage recorded by an earlier attempt (these claims are on attempt 2).
# The app's own bookkeeping from that attempt: two LinkedIn keys, and one unrelated key.
LINKEDIN_SERVER = {"linkedinBrowserAttempts": [{"attempt": 1, "status": "stopped"}], "linkedinFailureRecovery": {"attempt": 1}}
RECEIPTS = {"publicSourceReceipts": {"receipt-synthetic": {"http_status": 200}}}
EARLIER_ATTEMPT = {
    "linkedin_collection": {"attempt": 1, "collected": True},
    "linkedin_collection_result": {"collection": {"pages": 2}},
    "message": "Synthetic progress",
}


def prompt_parts(prompt: str) -> tuple[str, dict]:
    match = re.search(r"\n\n<compass_task_data>\n(.*)\n</compass_task_data>\n$", prompt, re.S)
    assert match, "prompt has no task data block"
    return prompt[: match.start()], json.loads(match.group(1))


class CodexPromptViewTest(unittest.TestCase):
    def prompt(self, claim: TaskClaim) -> tuple[str, dict]:
        return prompt_parts(CodexAdapter("https://compass.example.com")._prompt(claim))

    def assert_model_view(self, data: dict, active: list[str]) -> None:
        self.assertNotIn("requestedSources", data["payload"])
        self.assertNotIn("linkedinSkipped", data["payload"])
        self.assertEqual(data["payload"]["sources"], active)
        self.assertEqual(data["payload"]["execution"]["sources"], active)

    def test_linkedin_requested_but_not_connected(self) -> None:
        claim = search_claim(copy.deepcopy(SKIPPED))
        instructions, data = self.prompt(claim)
        self.assert_model_view(data, ["public"])
        self.assertNotIn("linkedin", json.dumps(data).lower())
        self.assertIn(LINKEDIN_INACTIVE_INSTRUCTION, instructions)
        self.assertNotIn(COLLECTION_SENTENCE, instructions)
        # The worker's own claim keeps what the search asked for.
        self.assertEqual(claim.task["payload"]["requestedSources"], ["linkedin", "public"])
        self.assertEqual(claim.task["payload"]["linkedinSkipped"], "not_connected")

    def test_linkedin_active_for_the_model(self) -> None:
        claim = search_claim(copy.deepcopy(ACTIVE))
        instructions, data = self.prompt(claim)
        self.assert_model_view(data, ["linkedin", "public"])
        self.assertIn(COLLECTION_SENTENCE, instructions)
        self.assertNotIn(LINKEDIN_INACTIVE_INSTRUCTION, instructions)
        self.assertEqual(claim.task["payload"]["requestedSources"], ["linkedin", "public"])

    def test_linkedin_never_requested(self) -> None:
        claim = search_claim(copy.deepcopy(ABSENT))
        instructions, data = self.prompt(claim)
        self.assert_model_view(data, ["public"])
        self.assertIn(LINKEDIN_INACTIVE_INSTRUCTION, instructions)
        self.assertNotIn(COLLECTION_SENTENCE, instructions)
        self.assertEqual(claim.task["payload"], ABSENT)

    def test_a_skipped_and_an_unrequested_linkedin_look_the_same_to_the_model(self) -> None:
        skipped = self.prompt(search_claim(copy.deepcopy(SKIPPED)))
        absent = self.prompt(search_claim(copy.deepcopy(ABSENT)))
        self.assertEqual(skipped, absent)

    def test_any_linkedin_payload_key_follows_linkedin(self) -> None:
        # linkedinPace stands for a LinkedIn field this code does not know yet.
        inactive = search_claim({**copy.deepcopy(SKIPPED), "linkedinPace": {"synthetic": True}})
        _, data = self.prompt(inactive)
        self.assertEqual([key for key in data["payload"] if key.startswith("linkedin")], [])
        self.assertIn("linkedinPace", inactive.task["payload"])
        active = search_claim({**copy.deepcopy(ACTIVE), "linkedinPace": {"synthetic": True}})
        _, data = self.prompt(active)
        self.assertEqual(data["payload"]["linkedinPace"], {"synthetic": True})
        self.assertIn("linkedinAccount", data["payload"])

    def test_an_earlier_attempts_linkedin_checkpoint_is_hidden_once_linkedin_is_inactive(self) -> None:
        claim = search_claim(copy.deepcopy(SKIPPED), checkpoint=copy.deepcopy(EARLIER_ATTEMPT))
        instructions, data = self.prompt(claim)
        # The earlier attempt's progress message goes with its LinkedIn state.
        self.assertEqual(data["checkpoint"], {})
        self.assertNotIn("The worker's LinkedIn stage has run", instructions)
        # The worker's own claim keeps the stored checkpoint.
        self.assertEqual(claim.task["checkpoint"], EARLIER_ATTEMPT)
        # While the model reads LinkedIn itself, the checkpoint is shown whole.
        active = search_claim(copy.deepcopy(ACTIVE), checkpoint=copy.deepcopy(EARLIER_ATTEMPT))
        self.assertEqual(self.prompt(active)[1]["checkpoint"], EARLIER_ATTEMPT)

    def test_a_skipped_linkedin_with_an_earlier_stage_looks_like_none(self) -> None:
        stage_only = {key: value for key, value in EARLIER_ATTEMPT.items() if key != "message"}
        skipped = self.prompt(search_claim(copy.deepcopy(SKIPPED), checkpoint=copy.deepcopy(stage_only)))
        absent = self.prompt(search_claim(copy.deepcopy(ABSENT)))
        self.assertEqual(skipped, absent)

    def test_the_apps_linkedin_bookkeeping_follows_the_linkedin_stage(self) -> None:
        checkpoint = {**copy.deepcopy(EARLIER_ATTEMPT), "_server": {**copy.deepcopy(LINKEDIN_SERVER), **RECEIPTS}}
        # LinkedIn inactive, stage from an earlier attempt: only the linkedin… _server keys go.
        claim = search_claim(copy.deepcopy(SKIPPED), checkpoint=copy.deepcopy(checkpoint))
        self.assertEqual(self.prompt(claim)[1]["checkpoint"], {"_server": RECEIPTS})
        self.assertEqual(claim.task["checkpoint"], checkpoint)
        # Nothing else left in _server: it is dropped from the view.
        only_linkedin = search_claim(copy.deepcopy(SKIPPED), checkpoint={**copy.deepcopy(EARLIER_ATTEMPT), "_server": copy.deepcopy(LINKEDIN_SERVER)})
        self.assertNotIn("_server", self.prompt(only_linkedin)[1]["checkpoint"])
        # The stage ran in this attempt: the checkpoint, _server included, is shown whole.
        current = {**checkpoint, "linkedin_collection": {"attempt": 2, "collected": True}}
        self.assertEqual(self.prompt(search_claim(copy.deepcopy(SKIPPED), checkpoint=copy.deepcopy(current)))[1]["checkpoint"], current)
        # LinkedIn active for the model: shown whole.
        self.assertEqual(self.prompt(search_claim(copy.deepcopy(ACTIVE), checkpoint=copy.deepcopy(checkpoint)))[1]["checkpoint"], checkpoint)
        # A _server that is not a plain object is left alone.
        odd = {**copy.deepcopy(EARLIER_ATTEMPT), "_server": ["linkedinBrowserAttempts"]}
        self.assertEqual(self.prompt(search_claim(copy.deepcopy(SKIPPED), checkpoint=odd))[1]["checkpoint"]["_server"], ["linkedinBrowserAttempts"])

    def test_skipped_linkedin_bookkeeping_looks_like_none(self) -> None:
        stage = {key: value for key, value in EARLIER_ATTEMPT.items() if key != "message"}
        cases = (
            ({**stage, "_server": copy.deepcopy(LINKEDIN_SERVER)}, {}),
            ({**stage, "_server": {**copy.deepcopy(LINKEDIN_SERVER), **RECEIPTS}}, {"_server": RECEIPTS}),
        )
        for skipped_checkpoint, absent_checkpoint in cases:
            skipped = self.prompt(search_claim(copy.deepcopy(SKIPPED), checkpoint=copy.deepcopy(skipped_checkpoint)))
            absent = self.prompt(search_claim(copy.deepcopy(ABSENT), checkpoint=copy.deepcopy(absent_checkpoint)))
            self.assertEqual(skipped, absent)

    def test_every_earlier_linkedin_key_budget_split_and_message_is_hidden(self) -> None:
        checkpoint = {
            **copy.deepcopy(EARLIER_ATTEMPT),
            "linkedinBrowserReceiptRecoveries": [{"attempt": 1}],
            "public_search_remaining_budget": {"linkedinLimit": {"maxPages": 8}, "linkedinUsed": {"pages": 2}},
            "message": "LinkedIn collection stage finished; recorded the shared budget",
            "public_web": {"complete": False},
        }
        claim = search_claim(copy.deepcopy(SKIPPED), checkpoint=copy.deepcopy(checkpoint))
        self.assertEqual(self.prompt(claim)[1]["checkpoint"], {"public_web": {"complete": False}})
        self.assertEqual(claim.task["checkpoint"], checkpoint)

    def test_an_ordinary_public_searchs_checkpoint_is_unchanged(self) -> None:
        checkpoint = {"message": "Saved 2 roles", "public_web": {"complete": False}, "_server": RECEIPTS}
        claim = search_claim(copy.deepcopy(ABSENT), checkpoint=copy.deepcopy(checkpoint))
        self.assertEqual(self.prompt(claim)[1]["checkpoint"], checkpoint)

    def test_the_current_attempt_exception_needs_a_real_attempt_and_a_finished_stage(self) -> None:
        budget = {"public_search_remaining_budget": {"linkedinLimit": {"maxPages": 8}}, "message": "Synthetic progress"}

        def view(task_attempt: dict, stage: dict):
            task = {"kind": "search", "payload": copy.deepcopy(SKIPPED), **task_attempt,
                    "checkpoint": {"linkedin_collection": stage, **copy.deepcopy(budget)}}
            return model_checkpoint(task)

        # No attempt number on either side, a boolean or a non-positive one: hidden.
        self.assertEqual(view({}, {"collected": True}), {})
        self.assertEqual(view({"attemptCount": None}, {"attempt": None, "collected": True}), {})
        self.assertEqual(view({"attemptCount": 1}, {"attempt": True, "collected": True}), {})
        self.assertEqual(view({"attemptCount": True}, {"attempt": 1, "collected": True}), {})
        self.assertEqual(view({"attemptCount": 0}, {"attempt": 0, "collected": True}), {})
        # Recorded for this attempt but never finished: hidden.
        self.assertEqual(view({"attemptCount": 2}, {"attempt": 2, "collected": False}), {})
        # Finished in this attempt, collected or partial (what the router writes): shown whole.
        partial = {"attempt": 2, "collected": False, "stage_finished": True}
        self.assertEqual(view({"attemptCount": 2}, partial), {"linkedin_collection": partial, **budget})
        self.assertIn("public_search_remaining_budget", view({"attemptCount": 2}, {"attempt": 2, "collected": True}))
        # attemptCount present but None falls back to attempt_count.
        self.assertEqual(view({"attemptCount": None, "attempt_count": 2}, partial), {"linkedin_collection": partial, **budget})

    def test_the_browser_follows_linkedin_for_the_model(self) -> None:
        adapter = CodexAdapter(
            "https://compass.example.com", browser_mcp_url="http://127.0.0.1:9876/mcp",
            browser_mcp_enabled_tools=("navigate", "snapshot"),
        )
        self.assertTrue(adapter._uses_browser(search_claim(copy.deepcopy(ACTIVE)).task))
        self.assertFalse(adapter._uses_browser(search_claim(copy.deepcopy(SKIPPED)).task))
        finished = search_claim(copy.deepcopy(ACTIVE), checkpoint={"linkedin_collection": {"attempt": 2, "collected": True}})
        self.assertFalse(adapter._uses_browser(finished.task))

    def test_other_kinds_are_unchanged(self) -> None:
        claim = TaskClaim(
            task={"id": "q", "kind": "question", "attemptCount": 1, "payload": {"note": "x"}},
            claim_token="t", lease_expires_at=None, heartbeat_interval_seconds=30,
        )
        instructions, data = self.prompt(claim)
        self.assertEqual(data["payload"], {"note": "x"})
        self.assertNotIn(LINKEDIN_INACTIVE_INSTRUCTION, instructions)


class RoutedSearchViewTest(unittest.TestCase):
    """LinkedIn connected: fixed code reads it, then the assistant does the public part."""

    class Collector:
        def run(self, collection_claim, _control):
            return AdapterResult(
                status="succeeded", summary="LinkedIn read", cleanup_confirmed=True,
                checkpoint={"linkedin_collection": {"attempt": collection_claim.task["attemptCount"], "collected": True}},
                result={"collection": {"pages": 2, "details": 3}},
            )

    class Assistant:
        def __init__(self) -> None:
            self.claims: list[TaskClaim] = []
            self.prompts: list[str] = []

        def run(self, staged_claim, _control):
            self.claims.append(staged_claim)
            self.prompts.append(CodexAdapter("https://compass.example.com")._prompt(staged_claim))
            return AdapterResult(status="succeeded", summary="Public done", cleanup_confirmed=True, result={})

    class Control:
        cancelled = False

        def report_progress(self, **_value) -> bool:
            return True

    def test_the_assistant_stage_sees_only_the_public_source(self) -> None:
        assistant = self.Assistant()
        readings = iter((0, 30))
        routing = SearchRoutingAdapter("https://synthetic.invalid", assistant, clock=lambda: next(readings))
        routing.collector = self.Collector()
        routing.run(search_claim(copy.deepcopy(ACTIVE)), self.Control())

        staged = assistant.claims[0].task
        # What the worker hands its assistant stage keeps the request and account.
        self.assertEqual(staged["payload"]["requestedSources"], ["linkedin", "public"])
        self.assertIn("linkedinAccount", staged["payload"])
        self.assertEqual(staged["payload"]["sources"], ["public"])

        instructions, data = prompt_parts(assistant.prompts[0])
        self.assertNotIn("requestedSources", data["payload"])
        self.assertNotIn("linkedinAccount", data["payload"])
        self.assertEqual(data["payload"]["sources"], ["public"])
        self.assertEqual(data["payload"]["execution"]["sources"], ["public"])
        self.assertIn(LINKEDIN_INACTIVE_INSTRUCTION, instructions)
        self.assertIn("The worker's LinkedIn stage has run for this search.", instructions)
        self.assertNotIn(COLLECTION_SENTENCE, instructions)
        # This attempt's LinkedIn stage stays in the checkpoint the public stage is shown.
        self.assertEqual(data["checkpoint"], staged["checkpoint"])
        for key in ("linkedin_collection", "linkedin_collection_result", "public_search_remaining_budget"):
            self.assertIn(key, data["checkpoint"])

    def test_a_finished_stage_hides_linkedin_even_if_sources_still_name_it(self) -> None:
        task = search_claim(copy.deepcopy(ACTIVE), checkpoint={"linkedin_collection": {"attempt": 2, "stage_finished": True}}).task
        view = model_payload(task)
        self.assertEqual(view["sources"], ["public"])
        self.assertEqual(view["execution"]["sources"], ["public"])
        self.assertNotIn("linkedinAccount", view)
        # A stage from an earlier attempt does not count.
        self.assertEqual(model_checkpoint(task), task["checkpoint"])
        earlier = search_claim(copy.deepcopy(ACTIVE), checkpoint={"linkedin_collection": {"attempt": 1, "collected": True}}).task
        self.assertEqual(model_payload(earlier)["sources"], ["linkedin", "public"])


class HermesCardViewTest(unittest.TestCase):
    def body(self, **kwargs) -> str:
        adapter = HermesKanbanAdapter(
            "https://compass.example", hermes_bin=sys.executable,
            source_env={"PATH": "/usr/bin", "HOME": "/tmp/test-user"},
            command_runner=lambda *_a, **_k: None, sleeper=lambda _: None,
        )
        return adapter._card_body("task-1", 2, "search", **kwargs)

    def test_the_card_tells_the_model_to_leave_linkedin_alone_unless_it_reads_it(self) -> None:
        self.assertIn(LINKEDIN_INACTIVE_INSTRUCTION, self.body())
        self.assertIn(LINKEDIN_INACTIVE_INSTRUCTION, self.body(linkedin_collected=True))
        self.assertNotIn(LINKEDIN_INACTIVE_INSTRUCTION, self.body(linkedin_active=True))


class HermesCreatedCardTest(unittest.TestCase):
    """The card the adapter actually creates, not only the body helper."""

    def card_body(self, payload: dict) -> str:
        scripted = ScriptedHermes()
        adapter = HermesKanbanAdapter(
            "https://compass.example", hermes_bin=sys.executable,
            source_env={"PATH": "/usr/bin", "HOME": "/tmp/test-user"},
            command_runner=scripted, sleeper=lambda _: None, poll_seconds=0.01,
        )
        claim = TaskClaim(
            task={"id": "task-1", "kind": "search", "executor": "hermes", "attemptCount": 2,
                  "payload": {**payload, "budgets": {"maxDurationSeconds": 120}}, "checkpoint": {}},
            claim_token="claim-token", lease_expires_at=None, heartbeat_interval_seconds=30,
        )
        self.assertEqual(adapter.run(claim, HermesControl()).status, "succeeded")
        create = next(argv for argv, _ in scripted.calls if "--idempotency-key" in argv)
        return create[create.index("--body") + 1]

    def test_the_created_card_carries_the_instruction_only_when_linkedin_is_inactive(self) -> None:
        self.assertIn(LINKEDIN_INACTIVE_INSTRUCTION, self.card_body(copy.deepcopy(SKIPPED)))
        self.assertNotIn(LINKEDIN_INACTIVE_INSTRUCTION, self.card_body(copy.deepcopy(ACTIVE)))


class DirectApiSearchViewTest(unittest.TestCase):
    def test_the_public_search_prompt_tells_the_model_to_leave_linkedin_alone(self) -> None:
        mcp = ApiMcp({"policyHash": "a" * 64, "effectivePolicy": {}})
        transport = ApiTransport([{"summary": "Nothing found.", "jobs": []}], web_search=True)
        adapter = DirectApiAdapter("https://jobs.example", transport, task_kinds=("search",), mcp_factory=lambda *_a: mcp)
        claim = search_claim(copy.deepcopy(SKIPPED), attempt=1)
        self.assertEqual(adapter.run(claim, ApiControl()).status, "succeeded")
        self.assertIn(LINKEDIN_INACTIVE_INSTRUCTION, transport.calls[0]["system"])


if __name__ == "__main__":
    unittest.main()
