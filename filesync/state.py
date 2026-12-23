"""Remember the last folders you used, so pickers open where you left off.

Stored as JSON in ``.filesync-state.json`` next to FileSync.py (override the
location with ``FILESYNC_STATE_FILE``). It is only a convenience: a missing or
unreadable file is ignored, and write errors never stop a copy.
"""

from __future__ import annotations

import json
import os

STATE_FILENAME = ".filesync-state.json"
PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# keys: pc_source, pc_destination, phone_source, phone_destination


def state_path() -> str:
    return os.environ.get("FILESYNC_STATE_FILE") or os.path.join(PROJECT_DIR, STATE_FILENAME)


def load_state(path: str | None = None) -> dict[str, str]:
    try:
        with open(path or state_path(), encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    return {str(key): value for key, value in data.items() if isinstance(value, str) and value}


def remember(key: str, value: str, path: str | None = None) -> None:
    """Save one remembered path. Silent on failure."""
    if not value:
        return
    path = path or state_path()
    data = load_state(path)
    if data.get(key) == value:
        return
    data[key] = value
    try:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(data, handle, indent=2)
            handle.write("\n")
        os.replace(tmp, path)
    except OSError:
        pass


def forget(key: str, path: str | None = None) -> None:
    """Remove one remembered value. Silent on failure."""
    path = path or state_path()
    data = load_state(path)
    if key not in data:
        return
    del data[key]
    try:
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(data, handle, indent=2)
            handle.write("\n")
        os.replace(tmp, path)
    except OSError:
        pass


def recall(key: str, path: str | None = None) -> str | None:
    return load_state(path).get(key)


def recall_pc_dir(label: str, path: str | None = None) -> str:
    """Last PC folder used for ``label`` ("source"/"destination"), or the home folder.

    Walks up to the nearest folder that still exists, so a deleted or unplugged
    folder never sends the picker back to the project directory.
    """
    remembered = recall(f"pc_{label}", path)
    candidate = os.path.expanduser(remembered) if remembered else os.path.expanduser("~")
    while candidate and not os.path.isdir(candidate):
        parent = os.path.dirname(candidate)
        if parent == candidate:
            return os.path.expanduser("~")
        candidate = parent
    return candidate or os.path.expanduser("~")
