"""FileSync settings: committed defaults in ``config.py``, machine-specific overrides in ``localsettings.py``.

Every setting has a default in ``filesync/config.py`` (committed, always present). A file
named ``localsettings.py`` next to ``FileSync.py`` is GITIGNORED and optional; any name set
there overrides the default, and it is where machine-specific values live: ``ADB_PATH``,
``STATE_FILE``, ``LOG_DIR`` and ``WSL_ADB_GLOB`` (file paths) are defined only here and in that file.
Copy ``localsettings.example.py`` to ``localsettings.py`` to start. It is read when FileSync
starts. A name it does not know, or a value of the wrong type, stops FileSync with a message
instead of being ignored. FileSync also writes ``ADB_PATH`` there itself, the first time it
has to ask where adb is.

Read settings as ``settings.NAME`` (not ``from ... import NAME``) so a changed value
is seen everywhere.
"""

from __future__ import annotations

import os
import re
import runpy

from filesync.config import *  # noqa: F403  (every default setting; see config.py)

PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL_SETTINGS_FILE = os.path.join(PROJECT_DIR, "localsettings.py")

# --- machine-specific (file paths): no default, set in localsettings.py -------------
ADB_PATH = ""  # full path to adb or its platform-tools folder; "" = look in the usual places
STATE_FILE = ""  # "" = STATE_FILENAME next to FileSync.py; or give a full path
LOG_DIR = ""  # "" = a "logs" folder next to FileSync.py; or give a full path
# Where to look for a Windows adb.exe when FileSync runs inside WSL (* matches any folder name;
# see localsettings.example.py). "" = do not look there.
WSL_ADB_GLOB = ""

_DEFAULTS = {name: value for name, value in dict(globals()).items() if name.isupper() and name != "LOCAL_SETTINGS_FILE"}
_DEFAULTS.pop("PROJECT_DIR", None)


class SettingsError(RuntimeError):
    """``localsettings.py`` could not be used."""


def _value_ok(name: str, value) -> bool:
    """Is the value of the right kind AND sensible (positive, in range, not blank)?"""
    default = _DEFAULTS[name]
    if isinstance(default, tuple):  # a list of whole numbers (all > 0) or of strings (none blank)
        kind = type(default[0])
        return (
            isinstance(value, (tuple, list))
            and bool(value)
            and all(type(v) is kind and (v > 0 if kind is int else bool(v.strip())) for v in value)
        )
    if isinstance(value, str):
        if name in ("BAR_DONE_CHAR", "BAR_ACTIVE_CHAR", "BAR_EMPTY_CHAR"):
            return len(value) == 1
        if name in ("SPARK_CHARS", "PHONE_ROOT", "STATE_FILENAME", "LOG_FILENAME", "ADB_DOWNLOAD_PAGE", "ADB_DOWNLOAD_ZIP"):
            return bool(value.strip())
        return isinstance(default, str)  # COPY_JOBS may be "auto" or a number written as text
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(default, str) and name != "COPY_JOBS":
        return False  # a number where text belongs
    if isinstance(default, int) and not isinstance(value, int):
        return False  # a count cannot be 2.5
    if name == "COPY_JOBS":
        return value > 0
    if name == "FREE_SPACE_RESERVE":  # 0 means no reserve; 1 would block every copy
        return 0 <= value < 1
    low, high = {"IMPROVE_RATIO": (1, None), "DEGRADE_RATIO": (0, 1)}.get(name, (0, None))  # all others: > 0
    return value > low and (high is None or value < high)


def load_local_settings(path: str | None = None, target: dict | None = None) -> list[str]:
    """Apply ``localsettings.py`` over the defaults in ``target`` (this module by default).

    Returns the names that were set. A missing file is fine. Raises ``SettingsError``
    for a file that does not run, an unknown name, or a value of the wrong type.
    """
    path = path or LOCAL_SETTINGS_FILE
    target = globals() if target is None else target
    if os.path.exists(path):
        try:
            found = runpy.run_path(path)
        except Exception as exc:
            raise SettingsError(f"{path} could not be read: {type(exc).__name__}: {exc}") from exc
        applied = []
        for name, value in found.items():
            if not name.isupper() or name.startswith("_"):
                continue
            if name not in _DEFAULTS:
                raise SettingsError(f"{path}: unknown setting {name}. Known settings: {', '.join(sorted(_DEFAULTS))}")
            if not _value_ok(name, value):
                raise SettingsError(f"{path}: {name} has the wrong kind of value ({value!r})")
            target[name] = tuple(value) if isinstance(_DEFAULTS[name], tuple) else value
            applied.append(name)
    else:
        applied = []
    # empty means "next to FileSync.py"; relative paths are relative to FileSync.py
    target["STATE_FILE"] = os.path.normpath(
        os.path.join(PROJECT_DIR, os.path.expanduser(target["STATE_FILE"] or target["STATE_FILENAME"]))
    )
    target["LOG_DIR"] = os.path.normpath(os.path.join(PROJECT_DIR, os.path.expanduser(target["LOG_DIR"] or "logs")))
    return applied


def save_setting(name: str, value, path: str | None = None) -> str:
    """Write ``NAME = value`` into ``localsettings.py`` (replacing an existing line) and use it now.

    Creates the file if needed. Returns the file's path; raises OSError if it cannot be written.
    """
    if name not in _DEFAULTS or not _value_ok(name, value):
        raise SettingsError(f"Cannot save {name}={value!r}")
    path = path or LOCAL_SETTINGS_FILE
    try:
        with open(path, encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except FileNotFoundError:
        lines = ["# Machine-specific FileSync settings. This file is gitignored.", ""]
    new_line = f"{name} = {value!r}"
    pattern = re.compile(rf"^{re.escape(name)}\s*=")
    for index, line in enumerate(lines):
        if pattern.match(line):
            lines[index] = new_line
            break
    else:
        lines.append(new_line)
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines) + "\n")
    if path == LOCAL_SETTINGS_FILE:
        globals()[name] = value
    return path


try:
    load_local_settings()
except SettingsError as exc:  # a bad localsettings.py is a startup error, not a traceback
    raise SystemExit(f"FileSync cannot start. {exc}") from None
