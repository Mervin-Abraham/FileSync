"""Tiny ``.env`` support so settings like ``ADB_PATH`` survive between runs.

The file lives next to ``FileSync.py``. Variables already set in the real
environment always win over the file. No third-party dependency is needed.
"""

from __future__ import annotations

import os
import re
import sys

ENV_FILENAME = ".env"
PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def env_file_path() -> str:
    return os.path.join(PROJECT_DIR, ENV_FILENAME)


def _parse_line(line: str) -> tuple[str, str] | None:
    text = line.strip()
    if not text or text.startswith("#") or "=" not in text:
        return None
    if text.startswith("export "):
        text = text[len("export "):].lstrip()
    key, value = text.split("=", 1)
    key = key.strip()
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        value = value[1:-1]
    return (key, value) if key else None


def load_env_file(path: str | None = None, environ=None) -> dict[str, str]:
    """Load ``KEY=VALUE`` lines into ``environ`` without overriding real env vars.

    Returns the values that were actually applied.
    """
    path = path or env_file_path()
    environ = os.environ if environ is None else environ
    applied: dict[str, str] = {}
    try:
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except OSError:
        return applied
    for line in lines:
        parsed = _parse_line(line)
        if parsed is None:
            continue
        key, value = parsed
        if value and key not in environ:
            environ[key] = value
            applied[key] = value
    return applied


def save_env_value(key: str, value: str, path: str | None = None) -> str:
    """Set ``key`` in the ``.env`` file (replacing an existing line). Returns the file path."""
    path = path or env_file_path()
    try:
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except OSError:
        lines = []
    new_line = f'{key}="{value}"' if (" " in value or "#" in value) else f"{key}={value}"
    replaced = False
    for index, line in enumerate(lines):
        parsed = _parse_line(line)
        if parsed and parsed[0] == key:
            lines[index] = new_line
            replaced = True
            break
    if not replaced:
        lines.append(new_line)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines) + "\n")
    return path


def normalize_adb_input(text: str, exists=os.path.exists, isdir=os.path.isdir, platform: str | None = None) -> str | None:
    """Turn what a user typed into a path to the adb executable, or None.

    Accepts the ``adb`` file itself or the ``platform-tools`` folder, with
    optional quotes and ``~``.
    """
    platform = sys.platform if platform is None else platform
    exe = "adb.exe" if platform == "win32" else "adb"
    cleaned = os.path.expanduser((text or "").strip().strip('"').strip("'"))
    if not cleaned:
        return None
    drive = re.match(r"^([A-Za-z]):[\\/](.*)$", cleaned)
    if drive and platform != "win32":
        # A Windows path typed inside WSL, e.g. C:\platform-tools -> /mnt/c/platform-tools
        cleaned = f"/mnt/{drive.group(1).lower()}/" + drive.group(2).replace("\\", "/")
    if platform != "win32" and not isdir(cleaned) and not exists(cleaned) and exists(cleaned + ".exe"):
        cleaned += ".exe"
    if isdir(cleaned):
        for name in (exe, "adb.exe"):
            candidate = os.path.join(cleaned, name)
            if exists(candidate):
                return candidate
        return None
    return cleaned if exists(cleaned) else None
