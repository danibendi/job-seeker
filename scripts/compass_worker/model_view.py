"""What a model is shown of a claimed task.

The worker itself keeps the whole claimed payload: retries and its own routing
start from ``requestedSources``. A model sees only the sources active for this
run, so it is never told that LinkedIn was wanted when LinkedIn is not one of
them, neither by the payload nor by an earlier attempt's checkpoint. The same
rule lives in ``src/lib/agent-task-context.ts`` for the task context the app
serves to a model.
"""

from __future__ import annotations

from typing import Any, Mapping

# Told to a model whenever LinkedIn is not one of its sources. It points the
# model away from LinkedIn; it is not a technical block. A public web search
# could still reach an anonymous public LinkedIn page, but never the owner's
# LinkedIn session or account.
LINKEDIN_INACTIVE_INSTRUCTION = (
    "LinkedIn is not one of your sources for this task. Do not open LinkedIn pages, "
    "and do not search the web for LinkedIn or its job listings."
)


def _is_attempt(value: Any) -> bool:
    """An attempt number: a whole number from 1 (``True`` is not one)."""
    return type(value) is int and value >= 1


def _attempt(task: Mapping[str, Any]) -> int | None:
    value = task.get("attemptCount")
    if value is None:
        value = task.get("attempt_count")
    return value if _is_attempt(value) else None


def linkedin_stage_finished(task: Mapping[str, Any]) -> bool:
    """The worker's fixed code has read LinkedIn for this attempt.

    A stage that ended as partial counts (``stage_finished``); one with no
    real attempt number never does.
    """
    checkpoint = task.get("checkpoint")
    stage = checkpoint.get("linkedin_collection") if isinstance(checkpoint, dict) else None
    attempt = _attempt(task)
    return bool(
        isinstance(stage, dict)
        and (stage.get("collected") is True or stage.get("stage_finished") is True)
        and attempt is not None
        and _is_attempt(stage.get("attempt"))
        and stage.get("attempt") == attempt
    )


def model_sources(task: Mapping[str, Any]) -> list[str]:
    """The sources a model works from in this run of a search."""
    payload = task.get("payload")
    sources = payload.get("sources") if isinstance(payload, dict) else None
    active = [item for item in sources if isinstance(item, str)] if isinstance(sources, list) else []
    return [item for item in active if item != "linkedin"] if linkedin_stage_finished(task) else active


def linkedin_active_for_model(task: Mapping[str, Any]) -> bool:
    """Whether a model may collect LinkedIn itself in this run."""
    return task.get("kind") == "search" and "linkedin" in model_sources(task)


def model_payload(task: Mapping[str, Any]) -> Any:
    """A search payload as a model sees it; other kinds are returned unchanged.

    ``sources`` and ``execution.sources`` name only the active sources.
    ``requestedSources`` is always left out, and so is every top-level key
    whose name starts with ``linkedin`` (``linkedinSkipped``,
    ``linkedinAccount`` and any later one) unless the model reads LinkedIn.
    """
    payload = task.get("payload", {})
    if task.get("kind") != "search" or not isinstance(payload, dict):
        return payload
    active = model_sources(task)
    keep_linkedin = linkedin_active_for_model(task)
    view = {
        key: value for key, value in payload.items()
        if key != "requestedSources" and (keep_linkedin or not (isinstance(key, str) and key.startswith("linkedin")))
    }
    if isinstance(view.get("sources"), list):
        view["sources"] = list(active)
    execution = view.get("execution")
    if isinstance(execution, dict) and isinstance(execution.get("sources"), list):
        view["execution"] = {**execution, "sources": list(active)}
    return view


# Left out with an earlier attempt's LinkedIn state: its budget split names
# LinkedIn's limit and use.
_EARLIER_LINKEDIN_BUDGET_KEY = "public_search_remaining_budget"


def _hidden_checkpoint_key(key: Any) -> bool:
    return isinstance(key, str) and (key.startswith("linkedin") or key == _EARLIER_LINKEDIN_BUDGET_KEY)


def model_checkpoint(task: Mapping[str, Any]) -> Any:
    """A search checkpoint as a model sees it; other kinds are returned unchanged.

    It is shown whole when LinkedIn is active for the model, or when the
    worker's LinkedIn stage finished in this attempt (``linkedin_stage_finished``):
    the public stage that follows needs its outcome and
    ``public_search_remaining_budget``. Otherwise any LinkedIn state left by an
    earlier attempt is hidden: every top-level key whose name starts with
    ``linkedin``, ``public_search_remaining_budget``, and every key of the
    app's own ``_server`` state whose name starts with ``linkedin`` (an emptied
    ``_server`` is dropped). When anything was hidden, the earlier attempt's
    progress ``message`` goes too; an ordinary public search keeps it.
    """
    checkpoint = task.get("checkpoint")
    if (task.get("kind") != "search" or not isinstance(checkpoint, dict)
            or linkedin_active_for_model(task) or linkedin_stage_finished(task)):
        return checkpoint
    server = checkpoint.get("_server")
    server_linkedin = isinstance(server, dict) and any(
        isinstance(key, str) and key.startswith("linkedin") for key in server
    )
    if not any(_hidden_checkpoint_key(key) for key in checkpoint) and not server_linkedin:
        return checkpoint
    view = {key: value for key, value in checkpoint.items() if not _hidden_checkpoint_key(key) and key != "message"}
    if server_linkedin:
        kept = {key: value for key, value in server.items() if not (isinstance(key, str) and key.startswith("linkedin"))}
        if kept:
            view["_server"] = kept
        else:
            view.pop("_server", None)
    return view


__all__ = [
    "LINKEDIN_INACTIVE_INSTRUCTION",
    "linkedin_active_for_model",
    "linkedin_stage_finished",
    "model_checkpoint",
    "model_payload",
    "model_sources",
]
