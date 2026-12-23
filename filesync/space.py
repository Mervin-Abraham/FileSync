"""Free-space check for a copy destination (PC folder or phone), same rule for both."""

from __future__ import annotations

import os
import shutil
from dataclasses import dataclass

from filesync import settings
from filesync.adb import build_shell_command, run_shell

@dataclass(frozen=True)
class SpaceCheck:
    free: int
    total: int
    need: int
    reserve: int

    @property
    def ok(self) -> bool:
        return self.free - self.need >= self.reserve

    @property
    def shortfall(self) -> int:
        """Bytes that must be freed (or removed from the copy) to pass the check."""
        return max(0, self.need + self.reserve - self.free)

    @property
    def free_after(self) -> int:
        return max(0, self.free - self.need)


def check_space(free: int, total: int, need: int, fraction: float = settings.FREE_SPACE_RESERVE) -> SpaceCheck:
    return SpaceCheck(free=int(free), total=int(total), need=max(0, int(need)), reserve=int(total * fraction))


def parse_df_k(output: str) -> tuple[int, int] | None:
    """Return (free_bytes, total_bytes) from `df -k` output, or None.

    Anchors on the ``NN%`` column so a long, wrapped filesystem name does not
    shift the numbers.
    """
    for line in reversed((output or "").splitlines()):
        tokens = line.split()
        for index, token in enumerate(tokens):
            if token.endswith("%") and token[:-1].isdigit() and index >= 3:
                try:
                    free = int(tokens[index - 1]) * 1024
                    total = int(tokens[index - 3]) * 1024
                except ValueError:
                    break
                if total > 0:
                    return free, total
                break
    return None


def disk_space(kind: str, path: str, device: str | None, adb: str | None) -> tuple[int, int] | None:
    """(free_bytes, total_bytes) of the disk holding ``path``, or None if unknown."""
    try:
        if kind == "local":
            folder = os.path.abspath(path)  # a folder that doesn't exist yet: measure the nearest one that does
            while not os.path.exists(folder) and os.path.dirname(folder) != folder:
                folder = os.path.dirname(folder)
            usage = shutil.disk_usage(folder)
            return usage.free, usage.total
        if not adb or not device:
            return None
        result = run_shell(adb, device, build_shell_command("df", "-k", path))
        if result.returncode != 0:
            return None
        return parse_df_k(result.stdout or "")
    except (OSError, ValueError):
        return None


def check_dest_space(kind: str, path: str, device: str | None, adb: str | None, need: int) -> SpaceCheck | None:
    """Check that ``need`` bytes fit with the reserve left over. None if free space is unknown."""
    space = disk_space(kind, path, device, adb)
    if space is None:
        return None
    free, total = space
    return check_space(free, total, need)
