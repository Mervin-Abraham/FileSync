"""Dynamic parallel worker tuning for phone ↔ PC copies."""

from __future__ import annotations

import threading
from collections.abc import Callable

from filesync import settings


def copy_jobs_mode(value=None) -> tuple[int | None, bool]:
    """Return (fixed_jobs, auto_tune) from the COPY_JOBS setting (or ``value``, for tests).

    fixed_jobs is set when COPY_JOBS is a number; auto_tune when it is ``"auto"`` or unusable.
    """
    raw = str(settings.COPY_JOBS if value is None else value).strip().lower()
    if not raw or raw == "auto":
        return None, True
    try:
        jobs = int(raw)
    except ValueError:
        return None, True
    return max(1, min(jobs, settings.MAX_COPY_JOBS)), False


def should_probe(file_count: int, total_bytes: int = 0) -> bool:
    """Probe worker counts only for many, smallish files, where parallelism pays off."""
    if file_count < settings.MIN_FILES_TO_PROBE:
        return False
    # Above this average size one USB stream is the bottleneck: extra workers barely help, and a
    # probe would move gigabytes before the real copy starts.
    if total_bytes and total_bytes / file_count > settings.PROBE_MAX_AVG_BYTES:
        return False
    return True


def probe_optimal_jobs(
    relpaths: list[str],
    benchmark: Callable[[list[str], int], tuple[int, float, int]],
) -> int:
    """Run short probes on disjoint file batches; return the fastest worker count."""
    default_jobs = settings.DEFAULT_COPY_JOBS
    if len(relpaths) < settings.MIN_FILES_TO_PROBE:
        return default_jobs

    best_jobs = default_jobs
    best_bps = 0.0
    offset = 0
    for jobs in settings.PROBE_CANDIDATES:
        batch = relpaths[offset : offset + settings.PROBE_FILES_PER_CANDIDATE]
        offset += len(batch)
        if len(batch) < jobs:
            continue
        copied_bytes, elapsed, failed = benchmark(batch, jobs)
        if failed > max(1, len(batch) // 4):
            continue
        if elapsed <= 0 or copied_bytes <= 0:
            continue
        bps = copied_bytes / elapsed
        if bps > best_bps:
            best_bps = bps
            best_jobs = jobs
    return best_jobs


class AdaptiveLimiter:
    """Caps in-flight parallel copies; limit can change during a run."""

    def __init__(self, limit: int, minimum: int = settings.MIN_COPY_JOBS, maximum: int = 8):
        self._minimum = minimum
        self._maximum = maximum
        self._limit = max(minimum, min(limit, maximum))
        self._in_flight = 0
        self._lock = threading.Lock()
        self._cv = threading.Condition(self._lock)

    @property
    def limit(self) -> int:
        with self._lock:
            return self._limit

    def set_limit(self, limit: int) -> None:
        with self._lock:
            self._limit = max(self._minimum, min(limit, self._maximum))
            self._cv.notify_all()

    def acquire(self) -> None:
        with self._cv:
            while self._in_flight >= self._limit:
                self._cv.wait()
            self._in_flight += 1

    def release(self) -> None:
        with self._cv:
            self._in_flight -= 1
            self._cv.notify_all()
