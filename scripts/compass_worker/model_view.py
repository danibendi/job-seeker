"""What a model is shown of a claimed task.

The worker itself keeps the whole claimed payload: retries and its own routing
start from ``requestedSources``. A model sees only the sources active for this
run, so it is never told that LinkedIn was wanted when LinkedIn is not one of
them. The same rule lives in ``src/lib/agent-task-context.ts`` for the task
context the app serves to a model.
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


def _attempt(task: Mapping[str, Any]) -> Any:
    return task.get("attemptCount", task.get("attempt_count"))


def linkedin_stage_finished(task: Mapping[str, Any]) -> bool:
    """The worker's fixed code has read LinkedIn for this attempt."""
    checkpoint = task.get("checkpoint")
    stage = checkpoint.get("linkedin_collection") if isinstance(checkpoint, dict) else None
    return bool(
        isinstance(stage, dict)
        and (stage.get("collected") is True or stage.get("stage_finished") is True)
        and stage.get("attempt") == _attempt(task)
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
    ``requestedSources`` and ``linkedinSkipped`` are left out, and so is
    ``linkedinAccount`` when the model does not read LinkedIn.
    """
    payload = task.get("payload", {})
    if task.get("kind") != "search" or not isinstance(payload, dict):
        return payload
    active = model_sources(task)
    hidden = {"requestedSources", "linkedinSkipped"}
    if not linkedin_active_for_model(task):
        hidden.add("linkedinAccount")
    view = {key: value for key, value in payload.items() if key not in hidden}
    if isinstance(view.get("sources"), list):
        view["sources"] = list(active)
    execution = view.get("execution")
    if isinstance(execution, dict) and isinstance(execution.get("sources"), list):
        view["execution"] = {**execution, "sources": list(active)}
    return view


__all__ = [
    "LINKEDIN_INACTIVE_INSTRUCTION",
    "linkedin_active_for_model",
    "linkedin_stage_finished",
    "model_payload",
    "model_sources",
]
