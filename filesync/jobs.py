"""Remember a copy that did not finish, so it can be retried.

Saved in the same state file as the folder memory (``.filesync-state.json``).
Only one unfinished copy is kept: a newer one replaces it, and a clean finish of
the same copy clears it. Retrying simply runs the same copy again; files that are
already complete on the destination are skipped.
"""

from __future__ import annotations

import json
import time

from filesync.copy import Endpoint
from filesync.state import forget, recall, remember

KEY = "unfinished_job"


def needs_retry(counts: dict) -> bool:
    """True when a run ended early (errors, failed files, or stopped with Ctrl+C)."""
    return bool(counts.get("failed") or counts.get("error") or counts.get("stopped"))


def _endpoint_dict(endpoint: Endpoint) -> dict:
    return {"kind": endpoint.kind, "path": endpoint.path, "device": endpoint.device}


def make_job(source: Endpoint, dest: Endpoint, prefix: str, ignore_prefixes, counts: dict) -> dict:
    return {
        "source": _endpoint_dict(source),
        "dest": _endpoint_dict(dest),
        "prefix": prefix or "",
        "ignore": list(ignore_prefixes or []),
        "failed": int(counts.get("failed") or 0),
        "stopped": bool(counts.get("stopped")),
        "at": time.strftime("%d %b %Y, %H:%M"),
    }


def _endpoint_from(data) -> Endpoint | None:
    if not isinstance(data, dict) or data.get("kind") not in ("local", "mtp") or not data.get("path"):
        return None
    device = data.get("device")
    return Endpoint(data["kind"], data["path"], device if isinstance(device, str) and device else None)


def endpoints(job: dict) -> tuple[Endpoint, Endpoint]:
    return _endpoint_from(job["source"]), _endpoint_from(job["dest"])


def save_job(job: dict, path: str | None = None) -> None:
    remember(KEY, json.dumps(job, ensure_ascii=False), path)


def load_job(path: str | None = None) -> dict | None:
    """The saved unfinished copy, or None if there is none or it can't be read."""
    raw = recall(KEY, path)
    if not raw:
        return None
    try:
        job = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(job, dict) or None in (_endpoint_from(job.get("source")), _endpoint_from(job.get("dest"))):
        return None
    job["prefix"] = job.get("prefix") if isinstance(job.get("prefix"), str) else ""
    ignore = job.get("ignore")
    job["ignore"] = [x for x in ignore if isinstance(x, str)] if isinstance(ignore, list) else []
    return job


def clear_job(path: str | None = None) -> None:
    forget(KEY, path)


def same_job(job: dict, source: Endpoint, dest: Endpoint, prefix: str) -> bool:
    saved_source, saved_dest = endpoints(job)
    return (
        (saved_source.kind, saved_source.path) == (source.kind, source.path)
        and (saved_dest.kind, saved_dest.path) == (dest.kind, dest.path)
        and (job.get("prefix") or "") == (prefix or "")
    )


def record_result(source: Endpoint, dest: Endpoint, prefix: str, ignore_prefixes, counts: dict) -> None:
    """After a run: save it for retry if it did not finish, clear it if it finished cleanly."""
    if needs_retry(counts):
        save_job(make_job(source, dest, prefix, ignore_prefixes, counts))
        return
    saved = load_job()
    if saved is not None and same_job(saved, source, dest, prefix):
        clear_job()


def retry_label(failed: int, stopped: bool = False) -> str:
    if failed:
        return f"Retry the {failed:,} failed file{'s' if failed != 1 else ''}"
    return "Resume the copy" if stopped else "Retry the copy"
