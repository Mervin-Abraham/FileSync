"""Pause and resume a running copy from the keyboard.

``p`` pauses, ``p`` again resumes. Pausing ends the adb transfers that are running
but keeps their half-copied files, so the cable can be unplugged and the copy
continues from where each file stopped. The listener only runs in a real terminal.
"""

from __future__ import annotations

import os
import sys
import threading
from collections.abc import Callable

POLL_SECONDS = 0.2


class TransferControl:
    """Shared pause state, set from the keyboard thread and read by the copy workers."""

    def __init__(self) -> None:
        self._paused = threading.Event()
        self._resume = threading.Event()
        self._killer: Callable[[], None] | None = None

    def set_killer(self, killer: Callable[[], None]) -> None:
        """Function that ends running transfers; called when a pause is requested."""
        self._killer = killer

    @property
    def paused(self) -> bool:
        return self._paused.is_set()

    @property
    def resume_requested(self) -> bool:
        return self._resume.is_set()

    def pause(self) -> None:
        if self._paused.is_set():
            return
        self._resume.clear()
        self._paused.set()
        if self._killer is not None:
            self._killer()

    def request_resume(self) -> None:
        if self._paused.is_set():
            self._resume.set()

    def toggle(self) -> None:
        if self._paused.is_set():
            self.request_resume()
        else:
            self.pause()

    def wait_for_resume(self) -> None:
        """Block until a resume is requested. Polls so Ctrl+C still gets through."""
        while not self._resume.wait(POLL_SECONDS):
            pass

    def finish_resume(self) -> None:
        """Workers may start again."""
        self._resume.clear()
        self._paused.clear()

    def reset(self) -> None:
        self.finish_resume()


control = TransferControl()


def _read_key_posix(stop: threading.Event, on_key: Callable[[str], None]) -> None:
    import select
    import termios
    import tty

    fd = sys.stdin.fileno()
    try:
        saved = termios.tcgetattr(fd)
    except termios.error:
        return
    try:
        tty.setcbreak(fd)  # keys arrive at once; Ctrl+C still works
        while not stop.is_set():
            ready, _w, _x = select.select([fd], [], [], POLL_SECONDS)
            if ready:
                data = os.read(fd, 32)
                if not data:
                    return
                for char in data.decode("utf-8", "ignore"):
                    on_key(char)
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, saved)


def _read_key_windows(stop: threading.Event, on_key: Callable[[str], None]) -> None:
    import msvcrt

    while not stop.wait(POLL_SECONDS):
        while msvcrt.kbhit():
            on_key(msvcrt.getwch())


class KeyListener:
    """Context manager: while active, ``p`` toggles the pause state."""

    def __init__(self, target: TransferControl = control, on_key: Callable[[str], None] | None = None):
        self._target = target
        self._on_key = on_key or self._handle
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def _handle(self, char: str) -> None:
        if char.lower() == "p":
            self._target.toggle()

    @staticmethod
    def available() -> bool:
        try:
            return bool(sys.stdin and sys.stdin.isatty() and sys.stdout.isatty())
        except (AttributeError, ValueError):
            return False

    def __enter__(self) -> "KeyListener":
        if self.available():
            reader = _read_key_windows if os.name == "nt" else _read_key_posix
            self._thread = threading.Thread(target=reader, args=(self._stop, self._on_key), daemon=True)
            self._thread.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)
        return False
