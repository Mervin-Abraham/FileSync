"""Live transfer metrics and terminal sparklines."""

from __future__ import annotations

import time
from collections import deque

from filesync import settings


def render_file_progress_bar(
    done: int,
    total: int,
    *,
    active: int = 0,
    width: int = settings.SPARKLINE_WIDTH,
    done_char: str = settings.BAR_DONE_CHAR,
    active_char: str = settings.BAR_ACTIVE_CHAR,
    empty_char: str = settings.BAR_EMPTY_CHAR,
) -> str:
    """Block bar for file job progress: done, in-flight, and pending."""
    if width < 1:
        return ""
    if total <= 0:
        return empty_char * width

    done = min(max(0, done), total)
    active = min(max(0, active), total - done)

    done_blocks = int(width * done / total)
    active_blocks = int(width * active / total) if active else 0

    if done > 0 and done_blocks == 0:
        done_blocks = 1
    if active > 0 and active_blocks == 0 and done_blocks < width:
        active_blocks = 1

    if done >= total:
        return done_char * width

    used = done_blocks + active_blocks
    if used > width:
        active_blocks = max(0, active_blocks - (used - width))
        used = done_blocks + active_blocks
    pending_blocks = width - used
    return done_char * done_blocks + active_char * active_blocks + empty_char * pending_blocks


def render_sparkline(values: list[float], width: int = 20) -> str:
    """Render a one-line Unicode sparkline from numeric samples."""
    if width < 1:
        return ""
    if not values:
        return " " * width
    tail = list(values[-width:])
    if len(tail) < width:
        tail = [tail[0]] * (width - len(tail)) + tail if tail else [0.0] * width
    lo = min(tail)
    hi = max(tail)
    if hi <= 0:
        return settings.SPARK_CHARS[0] * width
    if hi <= lo:
        return settings.SPARK_CHARS[-1] * width
    last = len(settings.SPARK_CHARS) - 1
    out: list[str] = []
    for value in tail:
        index = int((value - lo) / (hi - lo) * last)
        out.append(settings.SPARK_CHARS[index])
    return "".join(out)


class TransferMetrics:
    """Sample overall speed and remaining files for live sparklines."""

    def __init__(self, spark_width: int = settings.SPARKLINE_WIDTH, history: int = settings.SPARKLINE_HISTORY):
        self.spark_width = spark_width
        self._overall_bps: deque[float] = deque(maxlen=history)
        self._files_remaining: deque[int] = deque(maxlen=history)
        self._started: float | None = None

    def start(self) -> None:
        self._started = time.perf_counter()

    def elapsed(self) -> float:
        if self._started is None:
            return 0.0
        return max(0.0, time.perf_counter() - self._started)

    def record(
        self,
        *,
        copied_bytes: int,
        files_done: int,
        total_files: int,
        transfer_bps: float = 0.0,
    ) -> None:
        if self._started is None:
            self.start()
        elapsed = self.elapsed()
        overall = copied_bytes / elapsed if elapsed > 0 and copied_bytes > 0 else 0.0
        if overall <= 0 and transfer_bps > 0:
            overall = transfer_bps
        self._overall_bps.append(overall)
        self._files_remaining.append(max(0, total_files - files_done))

    def overall_bps(self) -> float:
        if not self._overall_bps:
            return 0.0
        return self._overall_bps[-1]

    def speed_sparkline(self) -> str:
        return render_sparkline(list(self._overall_bps), self.spark_width)
