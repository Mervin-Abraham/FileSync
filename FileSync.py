from __future__ import annotations

import logging
import os
import subprocess
import sys
import webbrowser
from datetime import datetime

from filesync import settings, ui
from filesync.adb import (
    build_shell_command,
    devices_output,
    is_wsl,
    normalize_adb_input,
    parse_devices,
    remote_dir_exists,
    resolve_adb_path,
    run_shell,
)
from filesync.copy import Endpoint, dest_prefix_for, path_bytes, remove_stale_partials, source_job_stats, sync_directories
from filesync.manifest import load_manifest
from filesync.paths import is_ignored, join_mtp_path, join_relpath, parent_mtp_path, prune_ignore_prefixes
from filesync.sizes import local_tree_size, parse_du_sk, parse_stat_sizes
from filesync.space import check_dest_space
from filesync.jobs import clear_job, endpoints as job_endpoints, load_job, record_result, retry_label, needs_retry
from filesync.settings import save_setting
from filesync.state import recall, recall_pc_dir, remember

try:
    from tkinter import Tk, filedialog
except ImportError:  # python3-tk is not installed: "Type a path" still works
    Tk = filedialog = None


def parse_kind(text: str) -> str:
    """Parse a source/dest kind answer into 'mtp' or 'local'."""
    kind = text.strip().lower()
    if kind not in ("mtp", "local"):
        raise ValueError(f"Invalid kind: {text!r}. Expected 'mtp' or 'local'.")
    return kind


def select_device(devices: list[tuple[str, str | None]], choose) -> str | None:
    """Return a device serial, or None if the user goes back.

    Auto-selects when there is exactly one device.
    """
    if len(devices) == 1:
        serial, model = devices[0]
        label = f"{serial} - {model}" if model else serial
        ui.success(f"Using device: {label}")
        return serial

    options = [
        (str(index), f"{serial} - {model}" if model else serial)
        for index, (serial, model) in enumerate(devices, 1)
    ]
    options.append(("b", "Back"))
    ui.menu("Available devices", options)
    while True:
        answer = choose("Choice: ").strip()
        if answer.lower() == "b":
            return None
        if answer.isdigit():
            index = int(answer)
            if 1 <= index <= len(devices):
                return devices[index - 1][0]
        ui.warn("Enter a number from the list, or b to go back.")


def select_local_directory(title: str, initialdir: str | None = None) -> str:
    """Open a folder picker. Returns "" if cancelled or no GUI is available.

    On Linux tkinter needs the ``python3-tk`` package and a display; without them
    this returns "" and the caller falls back to "Type a path".
    """
    try:
        if Tk is None:
            raise ImportError("tkinter is not installed")
        root = Tk()
    except Exception:
        ui.warn("No folder picker available here (needs tkinter and a display). Use 'Type a path'.")
        return ""
    root.withdraw()
    try:
        path = filedialog.askdirectory(title=title, initialdir=initialdir or None)
    finally:
        root.destroy()
    if not path:
        return ""
    return path if os.path.isabs(path) else os.path.abspath(path)


def list_local_folder(path: str) -> tuple[list[str], list[tuple[str, int]]] | None:
    """Sub-folder names and (file name, size) pairs of a PC folder, or None if it can't be opened."""
    try:
        entries = sorted(os.scandir(path), key=lambda entry: entry.name.lower())
    except OSError:
        return None
    dirs: list[str] = []
    files: list[tuple[str, int]] = []
    for entry in entries:
        try:
            if entry.is_dir():
                dirs.append(entry.name)
            elif entry.is_file():
                files.append((entry.name, entry.stat().st_size))
        except OSError:
            continue
    return dirs, files


def prompt_local_directory(label: str, ask=ui.ask, browse=select_local_directory) -> str | None:
    key = f"pc_{label}"
    while True:
        ui.menu(f"{label} folder", [("1", "Browse…"), ("2", "Type a path"), ("b", "Back")])
        choice = ask("Choice: ").strip()
        if choice.lower() == "b":
            return None
        if choice == "1":
            picked = browse(f"Select {label} directory", initialdir=recall_pc_dir(label))
            if picked:
                remember(key, picked)
                return picked
            continue
        if choice == "2":
            typed = os.path.expanduser(ask("Path: ").strip().strip('"'))
            if os.path.isdir(typed):
                remember(key, os.path.abspath(typed))
                return os.path.abspath(typed)
            ui.warn("That path is not a folder.")
            continue
        ui.warn("Enter 1, 2, or b.")


def parse_ls_entries(output: str) -> tuple[list[str], int]:
    """Split `ls -1ap` output into directory names and a file count.

    Includes hidden names (`.thumbnails`, …). Skips `.` and `..`.
    """
    dirs: list[str] = []
    files = 0
    for line in output.splitlines():
        entry = line.strip()
        if not entry or entry in (".", "..", "./", "../"):
            continue
        if entry.endswith("/"):
            name = entry.rstrip("/")
            if name:
                dirs.append(name)
        else:
            files += 1
    return dirs, files


def _mtp_listing(adb: str, serial: str, current_path: str) -> tuple[list[str], int] | None:
    tries = (("-1ap",), ("-1a",), ("-1p",), ("-1",), ("-a",))
    result = None
    for flags in tries:
        result = run_shell(adb, serial, build_shell_command("ls", *flags, current_path))
        if result.returncode == 0:
            break
    if result is None or result.returncode != 0:
        ui.error(result.stderr.strip() if result and result.stderr else f"Failed to list {current_path}")
        return None
    stdout = result.stdout or ""
    raw_lines = [line.strip() for line in stdout.splitlines() if line.strip()]
    has_dir_marks = any(line.endswith("/") for line in raw_lines)
    dirs, files = parse_ls_entries(stdout)
    if raw_lines and not has_dir_marks:
        dirs = [
            line.rstrip("/")
            for line in raw_lines
            if line not in (".", "..", "./", "../")
        ]
        files = 0
    return dirs, files


def _mtp_file_sizes(adb: str, serial: str, folder: str) -> list[tuple[str, int]] | None:
    """Files directly inside a phone folder with their sizes, or None if the phone can't tell us."""
    result = run_shell(
        adb,
        serial,
        build_shell_command(
            "find", folder, "-maxdepth", "1", "-type", "f", "-exec", "stat", "-c", "%s %n", "{}", "+"
        ),
    )
    if result.returncode != 0:
        return None
    return parse_stat_sizes(result.stdout or "")


def list_child_files(source: Endpoint, rel: str, adb: str | None) -> list[tuple[str, int]]:
    """Files directly inside a source folder with sizes (empty if unknown)."""
    if source.kind == "local":
        path = os.path.join(source.path, *rel.split("/")) if rel else source.path
        listing = list_local_folder(path)
        return listing[1] if listing else []
    folder = join_mtp_path(source.path, rel) if rel else source.path
    return _mtp_file_sizes(adb or "", source.device or "", folder) or []


_mtp_size_cache: dict[tuple[str, str], dict[str, int]] = {}


def _mtp_folder_sizes(adb: str, serial: str, folder: str) -> dict[str, int]:
    """One-level tree sizes from `du -d 1 -sk`. Cached so going back is cheap.

    Do not fall back to `du -sk` on the same folder: that walks the whole
    tree again for a single total, which is why `/sdcard/` felt frozen.
    """
    if not folder:
        return {}
    cache_key = (serial, folder.rstrip("/") or folder)
    cached = _mtp_size_cache.get(cache_key)
    if cached is not None:
        return cached
    result = run_shell(adb, serial, build_shell_command("du", "-d", "1", "-sk", folder))
    sizes = parse_du_sk(result.stdout or "") if result.returncode == 0 else {}
    _mtp_size_cache[cache_key] = sizes
    return sizes


def child_folder_sizes(source: Endpoint, rel: str, names: list[str], adb: str | None) -> dict[str, int]:
    if not names:
        return {}
    if source.kind == "local":
        base = os.path.join(source.path, *rel.split("/")) if rel else source.path
        return {name: local_tree_size(os.path.join(base, name)) for name in names}
    folder = join_mtp_path(source.path, rel) if rel else source.path
    if folder.rstrip("/") == "/sdcard":
        return {}
    raw = _mtp_folder_sizes(adb or "", source.device or "", folder)
    mapped: dict[str, int] = {}
    for name in names:
        key = join_mtp_path(folder, name).rstrip("/")
        if key in raw:
            mapped[name] = raw[key]
    return mapped


def list_phone_directories(adb: str, serial: str, current_path: str) -> list[str] | None:
    listing = _mtp_listing(adb, serial, current_path)
    if listing is None:
        return None
    dirs, files = listing
    at_root = current_path.rstrip("/") == settings.PHONE_ROOT.rstrip("/")
    sized = _mtp_file_sizes(adb, serial, current_path) if files else None
    ui.folder_listing(current_path, dirs, files, at_root=at_root, files=sized)
    return dirs


def traverse_mtp_directories(
    adb: str,
    serial: str,
    current_path: str = settings.PHONE_ROOT,
    ask=ui.ask,
) -> str | None:
    """Walk phone folders. `b` goes up; at `/sdcard/` it returns None (back)."""
    if not current_path:
        current_path = settings.PHONE_ROOT
    while True:
        directories = list_phone_directories(adb, serial, current_path)
        if directories is None:
            if current_path.rstrip("/") != settings.PHONE_ROOT.rstrip("/"):
                current_path = settings.PHONE_ROOT
                continue
            return None

        choice = ask("Choice: ").strip()
        lowered = choice.lower()
        if lowered in ("0", "select"):
            return current_path
        if lowered in ("b", ".."):
            parent = parent_mtp_path(current_path, settings.PHONE_ROOT)
            if parent == current_path or current_path.rstrip("/") == settings.PHONE_ROOT.rstrip("/"):
                return None
            current_path = parent
            continue
        if choice.startswith("/"):
            current_path = join_mtp_path("/", choice.lstrip("/"))
            continue
        if choice.isdigit():
            index = int(choice)
            if 1 <= index <= len(directories):
                current_path = join_mtp_path(current_path, directories[index - 1])
                continue
        if choice in directories:
            current_path = join_mtp_path(current_path, choice)
            continue
        ui.warn("Enter 0 to use this folder, b to go back, or a folder number.")


def get_logger() -> logging.Logger:
    """The ``main`` logger, writing to ``logs/main_logger.log`` next to FileSync.py."""
    logger = logging.getLogger("main")
    if not logger.handlers:
        logger.setLevel(logging.INFO)
        try:
            os.makedirs(settings.LOG_DIR, exist_ok=True)
            handler: logging.Handler = logging.FileHandler(
                os.path.join(settings.LOG_DIR, settings.LOG_FILENAME), encoding="utf-8"
            )
        except OSError:  # read-only folder: keep copying, just without a log file
            handler = logging.NullHandler()
        handler.setFormatter(logging.Formatter("%(asctime)s - %(levelname)s - %(message)s"))
        logger.addHandler(handler)
    return logger


def run_once(
    source: Endpoint,
    dest: Endpoint,
    adb: str | None,
    dest_prefix: str = "",
    ignore_prefixes: list[str] | tuple[str, ...] = (),
    planned: dict | None = None,
) -> dict:
    return sync_directories(
        source,
        dest,
        adb=adb,
        logger=get_logger(),
        dest_prefix=dest_prefix,
        ignore_prefixes=ignore_prefixes,
        planned=planned,
    )


def resolve_adb_or_prompt(ask=ui.ask, open_url=webbrowser.open) -> str | None:
    """Find ADB; if it can't be found, point the user to Google's download and ask for its location.

    The answer is saved as ``ADB_PATH`` in ``localsettings.py`` next to FileSync.py
    so the user is never asked again. Returns None if the user skips.
    """
    try:
        return resolve_adb_path()
    except FileNotFoundError as exc:
        ui.error(str(exc))
    # Under WSL the phone's USB is only visible to Windows, so it needs the Windows build.
    windows = sys.platform == "win32" or is_wsl()
    system = "windows" if windows else "darwin" if sys.platform == "darwin" else "linux"
    ui.info("adb (Google's Android platform-tools) is not installed, or FileSync cannot find it.")
    ui.hint(f"Download it from Google: {settings.ADB_DOWNLOAD_PAGE}")
    ui.hint(f"Direct download for your system: {settings.ADB_DOWNLOAD_ZIP.format(os=system)}")
    if windows:
        ui.hint(r"Unzip it (for example to C:\platform-tools), then enter that folder below.")
        if is_wsl():
            ui.hint("You are in WSL: use the Windows download, because only Windows can see the phone's USB.")
    elif sys.platform == "darwin":
        ui.hint("Or install it with: brew install android-platform-tools")
    else:
        ui.hint("Or install it with: sudo apt install adb   (Debian/Ubuntu)")
    if ask("Open the download page in your browser? [Y/n]: ").strip().lower() not in ("n", "no"):
        try:
            opened = open_url(settings.ADB_DOWNLOAD_PAGE)
        except Exception:  # no browser available (headless, WSL without a handler)
            opened = False
        if not opened:
            ui.warn("Could not open a browser. Copy the link above into one.")
    ui.hint("Then enter the path to adb (or to its platform-tools folder). Press Enter to cancel.")
    while True:
        typed = ask("ADB path: ").strip()
        if not typed:
            return None
        adb = normalize_adb_input(typed)
        if adb:
            settings.ADB_PATH = adb
            try:
                saved = save_setting("ADB_PATH", adb)
                ui.success(f"Saved ADB_PATH to {saved}")
            except OSError as exc:
                ui.warn(f"Using it for this run only (could not write localsettings.py: {exc})")
            return adb
        ui.warn("No adb found there. Try the full path to adb, or the platform-tools folder.")


def _prompt_mtp_endpoint(start_path: str = settings.PHONE_ROOT) -> tuple[Endpoint | None, str | None]:
    """Resolve ADB, pick a device, walk folders. None endpoint means user went back."""
    adb = resolve_adb_or_prompt()
    if adb is None:
        return Endpoint(kind="mtp", path=""), None

    try:
        output = devices_output(adb)
    except (subprocess.SubprocessError, OSError) as exc:
        ui.error(f"Error listing devices: {exc}")
        return Endpoint(kind="mtp", path=""), adb

    devices = parse_devices(output)
    if not devices:
        ui.warn("No devices found. Please connect a device and try again.")
        return Endpoint(kind="mtp", path=""), adb

    serial = select_device(devices, choose=ui.ask)
    if serial is None:
        return None, adb
    path = traverse_mtp_directories(adb, serial, current_path=start_path or settings.PHONE_ROOT)
    if path is None:
        return None, adb
    return Endpoint(kind="mtp", path=path, device=serial), adb


def prompt_kind(label: str, ask=ui.ask, allow_back: bool = False) -> str | None:
    """Prompt for source/dest kind. Accepts 1/2 or mtp/local. None if back."""
    options = [("1", "Phone (ADB)"), ("2", "This PC")]
    if allow_back:
        options.append(("b", "Back"))
    while True:
        ui.menu(f"Select {label}", options)
        raw = ask("Choice: ")
        if allow_back and raw.strip().lower() == "b":
            return None
        try:
            if raw.strip() == "1":
                return "mtp"
            if raw.strip() == "2":
                return "local"
            return parse_kind(raw)
        except ValueError:
            ui.warn("Enter 1 or 2" + (", or b." if allow_back else "."))


def _prompt_endpoint(
    label: str,
    allow_back: bool = False,
    start_mtp: str = settings.PHONE_ROOT,
) -> tuple[Endpoint | None, str | None]:
    while True:
        kind = prompt_kind(label, allow_back=allow_back)
        if kind is None:
            return None, None
        if kind == "mtp":
            endpoint, adb = _prompt_mtp_endpoint(start_path=start_mtp)
            if endpoint is None:
                continue
            return endpoint, adb
        path = prompt_local_directory(label)
        if path is None:
            continue
        return Endpoint(kind="local", path=path), None


def list_child_directory_names(source: Endpoint, rel: str, adb: str | None) -> list[str] | None:
    if source.kind == "local":
        path = os.path.join(source.path, *rel.split("/")) if rel else source.path
        if not os.path.isdir(path):
            return None
        names = []
        for name in sorted(os.listdir(path), key=str.lower):
            if os.path.isdir(os.path.join(path, name)):
                names.append(name)
        return names
    folder = join_mtp_path(source.path, rel) if rel else source.path
    listing = _mtp_listing(adb, source.device, folder)
    if listing is None:
        return None
    return listing[0]


def parse_ignore_choice(text: str) -> tuple[str, int | None]:
    raw = text.strip().lower()
    if raw in ("0", "done"):
        return "done", None
    if raw in ("b", ".."):
        return "back", None
    if raw == "s":
        return "toggle_current", None
    if raw.isdigit():
        return "open", int(raw)
    return "unknown", None


def prompt_ignore_mode(ask=ui.ask) -> str:
    ui.menu(
        "This source",
        [("1", "Skip some folders"), ("2", "Copy everything"), ("b", "Back")],
    )
    while True:
        answer = ask("Choice: ").strip().lower()
        if answer in ("1", "i"):
            return "ignore"
        if answer in ("2", "all"):
            return "all"
        if answer == "b":
            return "back"
        ui.warn("Enter 1, 2, or b.")


def prompt_skip_folder_action(name: str, skipped: bool, ask=ui.ask) -> str:
    ui.skip_folder_action(name, skipped)
    while True:
        answer = ask("Choice: ").strip().lower()
        if answer in ("1", "open", "o"):
            return "open"
        if answer in ("2", "s", "skip", "unskip"):
            return "unskip" if skipped else "skip"
        if answer == "b":
            return "back"
        ui.warn("Enter 1, 2, or b.")


def _toggle_ignore(ignored: set[str], rel: str) -> set[str]:
    if rel in ignored:
        ignored.discard(rel)
    elif is_ignored(rel, list(ignored)):
        ui.warn("A parent folder is already skipped.")
    else:
        ignored.add(rel)
        ignored = set(prune_ignore_prefixes(list(ignored)))
    return ignored


def prompt_ignore_folders(
    source: Endpoint, adb: str | None, ask=ui.ask, initial: list[str] | None = None
) -> list[str] | None:
    ignored: set[str] = set(initial or [])
    current = ""
    known_sizes: dict[str, int] = {}  # relpath -> bytes, for files and folders we have seen
    source_total: int | None = None

    def size_of(rel: str) -> int:
        if rel not in known_sizes:
            known_sizes[rel] = path_bytes(source, rel, adb)
        return known_sizes[rel]

    while True:
        dirs = list_child_directory_names(source, current, adb)
        if dirs is None:
            ui.warn("Could not list folders.")
            if not current:
                return None
            current = join_relpath("", "/".join(current.split("/")[:-1])) if "/" in current else ""
            continue
        labels = {name for name in dirs if is_ignored(join_relpath(current, name), list(ignored))}
        display = source.path if not current else (
            os.path.join(source.path, *current.split("/")) if source.kind == "local"
            else join_mtp_path(source.path, current)
        )
        files = list_child_files(source, current, adb)
        dir_sizes = child_folder_sizes(source, current, dirs, adb)
        for name, size in files:
            known_sizes[join_relpath(current, name)] = size
        for name, size in dir_sizes.items():
            known_sizes[join_relpath(current, name)] = size
        if source_total is None:
            ui.hint("Measuring the total size…")
            source_total = path_bytes(source, "", adb)
        to_copy = max(0, source_total - sum(size_of(rel) for rel in ignored))
        shown_files = ui.ordered_files(files, settings.SKIP_FILE_LIMIT)
        skipped_files = {
            name for name, _size in shown_files if is_ignored(join_relpath(current, name), list(ignored))
        }
        ui.ignore_listing(
            display,
            dirs,
            labels,
            at_root=not current,
            dir_sizes=dir_sizes,
            files=files,
            skipped_files=skipped_files,
            totals=(to_copy, source_total),
        )
        raw_choice = ask("Choice: ")
        action, number = parse_ignore_choice(raw_choice)
        typed_name = raw_choice.strip()
        if action == "unknown" and any(name == typed_name for name, _size in files):
            ignored = _toggle_ignore(ignored, join_relpath(current, typed_name))
            continue
        if action == "done":
            return prune_ignore_prefixes(list(ignored))
        if action == "back":
            if not current:
                return None
            current = "/".join(current.split("/")[:-1])
            continue
        if action == "toggle_current":
            if not current:
                ui.warn("Pick a numbered folder first, then choose Skip.")
                continue
            already = current in ignored
            ignored = _toggle_ignore(ignored, current)
            if not already and current in ignored:
                current = "/".join(current.split("/")[:-1])
            continue
        if action == "open" and number is not None:
            if len(dirs) < number <= len(dirs) + len(shown_files):
                file_name = shown_files[number - len(dirs) - 1][0]
                ignored = _toggle_ignore(ignored, join_relpath(current, file_name))
                continue
            if not (1 <= number <= len(dirs)):
                ui.warn("Enter a number from the list.")
                continue
            name = dirs[number - 1]
            rel = join_relpath(current, name)
            skipped = is_ignored(rel, list(ignored))
            next_action = prompt_skip_folder_action(name, skipped, ask=ask)
            if next_action == "open":
                current = rel
            elif next_action in ("skip", "unskip"):
                ignored = _toggle_ignore(ignored, rel)
            continue
        ui.warn("Type a folder or file number, 0 when finished, or b to go back.")


def folder_name_problem(name: str, windows_rules: bool = False) -> str:
    """Why ``name`` can't be a single folder name, or "" if it is fine."""
    if not name:
        return "Type a name."
    if name in (".", ".."):
        return "That is not a folder name."
    if "/" in name or "\\" in name:
        return "A folder name can't contain / or \\."
    if any(ord(ch) < 32 for ch in name):
        return "A folder name can't contain control characters."
    if windows_rules:
        bad = sorted({ch for ch in name if ch in '<>:"|?*'})
        if bad:
            return f"Windows folders can't contain {' '.join(bad)}"
        if name.endswith((" ", ".")):
            return "Windows folders can't end with a space or a dot."
    return ""


def dest_folder_exists(dest: Endpoint, name: str, adb: str | None) -> bool | None:
    """Does ``name`` exist inside the destination folder? None if we can't tell."""
    if dest.kind == "local":
        return os.path.isdir(os.path.join(dest.path, name))
    if not adb or not dest.device:
        return None
    return remote_dir_exists(adb, dest.device, join_mtp_path(dest.path, name))


def prompt_dest_folder(
    dest: Endpoint, prefix: str, adb: str | None, ask=ui.ask, exists=dest_folder_exists
) -> str | None:
    """Ask what to do when the folder FileSync would copy into does not exist yet.

    Returns the folder name to use ("" means copy straight into the destination),
    or None if the user goes back. Nothing is asked when the folder already exists
    (or we can't tell), so reruns resume exactly as before.
    """
    if not prefix or exists(dest, prefix, adb) is not False:
        return prefix
    windows_rules = dest.kind == "local" and (os.name == "nt" or dest.path.startswith("/mnt/"))
    while True:
        ui.menu(
            f'Folder "{prefix}" does not exist in {dest.path}',
            [
                ("1", f'Create "{prefix}"'),
                ("2", "Use a different name"),
                ("3", "Copy straight into this folder (no new folder)"),
                ("b", "Back"),
            ],
        )
        answer = ask("Choice: ").strip().lower()
        if answer == "1":
            return prefix
        if answer == "2":
            name = ask("Folder name: ").strip().strip('"')
            if not name:
                continue
            problem = folder_name_problem(name, windows_rules)
            if problem:
                ui.warn(problem)
                continue
            return name
        if answer == "3":
            return ""
        if answer == "b":
            return None
        ui.warn("Enter 1, 2, 3, or b.")


def wrapped_dest(dest: Endpoint, prefix: str) -> Endpoint:
    """Dest path as shown in recap, including the wrap folder when used."""
    if not prefix:
        return dest
    if dest.kind == "local":
        return Endpoint("local", os.path.join(dest.path, prefix), dest.device)
    return Endpoint("mtp", join_mtp_path(dest.path, prefix), dest.device)


def prompt_reuse_dest(last_dest: Endpoint, ask=ui.ask) -> str:
    """Second+ attempt: keep the previous dest or pick a new one."""
    ui.menu(
        "Destination",
        [
            ("1", f"Same as last — {ui.format_endpoint(last_dest)}"),
            ("2", "Choose new…"),
            ("b", "Back"),
        ],
    )
    while True:
        answer = ask("Choice: ").strip().lower()
        if answer in ("1", "same", "y", "yes"):
            return "same"
        if answer in ("2", "new", "n", "no"):
            return "new"
        if answer == "b":
            return "back"
        ui.warn("Enter 1, 2, or b.")


def prompt_next(ask=ui.ask, retry: str | None = None) -> str:
    """After a copy: retry it (when it did not finish), copy another folder, or quit."""
    if retry:
        ui.menu("Next", [("1", retry), ("2", "Copy another folder"), ("3", "Quit")])
        while True:
            answer = ask("Choice: ").strip().lower()
            if answer in ("1", "r", "retry"):
                return "retry"
            if answer in ("2", "again"):
                return "again"
            if answer in ("3", "q", "quit"):
                return "quit"
            ui.warn("Enter 1, 2, or 3.")
    ui.menu(
        "Next",
        [
            ("1", "Copy another folder"),
            ("2", "Quit"),
        ],
    )
    while True:
        answer = ask("Choice: ").strip().lower()
        if answer in ("1", "again", "y", "yes"):
            return "again"
        if answer in ("2", "3", "q", "quit"):
            return "quit"
        ui.warn("Enter 1 or 2.")


def prompt_resume(job: dict, ask=ui.ask) -> str:
    """At start-up: a copy from last time did not finish. retry / new / forget."""
    source, dest = job_endpoints(job)
    target = wrapped_dest(dest, job.get("prefix") or "")
    ui.warn(f"The last copy did not finish ({job.get('at', 'earlier')}).")
    ui.info(f"From:  {ui.format_endpoint(source)}")
    ui.info(f"To:    {ui.format_endpoint(target)}")
    ui.menu(
        "Last copy",
        [
            ("1", retry_label(int(job.get("failed") or 0), bool(job.get("stopped")))),
            ("2", "Start a new copy (ask again next time)"),
            ("3", "Forget it"),
        ],
    )
    while True:
        answer = ask("Choice: ").strip().lower()
        if answer in ("1", "r", "retry"):
            return "retry"
        if answer in ("2", "n", "new"):
            return "new"
        if answer in ("3", "f", "forget"):
            return "forget"
        ui.warn("Enter 1, 2, or 3.")


def resume_job(job: dict, adb_resolver=None, list_devices=None) -> tuple | None:
    """Rebuild (source, dest, adb, ignore_prefixes, prefix) from a saved job.

    Phone serials are re-checked: the same phone is used if it is connected, or the
    only connected phone. Returns None (after saying why) if it can't be resumed.
    """
    source, dest = job_endpoints(job)
    adb = None
    if "mtp" in (source.kind, dest.kind):
        adb = (adb_resolver or resolve_adb_or_prompt)()
        if adb is None:
            return None
        try:
            output = (list_devices or devices_output)(adb)
        except (subprocess.SubprocessError, OSError) as exc:
            ui.error(f"Error listing devices: {exc}")
            return None
        serials = [serial for serial, _model in parse_devices(output)]
        if not serials:
            ui.warn("No phone found. Connect it (check the cable and USB debugging), then try again.")
            return None
        for endpoint in (source, dest):
            if endpoint.kind != "mtp":
                continue
            if endpoint.device in serials:
                continue
            if len(serials) == 1:
                endpoint.device = serials[0]
            else:
                ui.warn(f"Phone {endpoint.device} is not connected.")
                return None
    return source, dest, adb, list(job.get("ignore") or []), job.get("prefix") or ""


def confirm_copy(
    source: Endpoint,
    dest: Endpoint,
    ask=ui.ask,
    ignored: list[str] | None = None,
    stats: dict | None = None,
    space=None,
    space_unknown: bool = False,
) -> str:
    ui.recap(source, dest, ignored=ignored, stats=stats, space=space, space_unknown=space_unknown)
    blocked = space is not None and not space.ok
    if blocked:
        ui.menu("Then", [("2", "Cancel"), ("b", "Back (skip some folders or free up space)")])
    else:
        ui.menu("Then", [("1", "Start copy"), ("2", "Cancel"), ("b", "Back")])
    while True:
        answer = ask("Choice: ").strip().lower()
        if answer in ("1", "c", "confirm", "y", "yes"):
            if blocked:
                ui.warn("Not enough space on the destination. Go back, skip some folders or free up space.")
                continue
            return "start"
        if answer in ("2", "n", "no"):
            return "cancel"
        if answer == "b":
            return "back"
        ui.warn("Enter 1, 2, or b.")


def choose_skips_and_destination(
    source: Endpoint,
    source_adb: str | None,
    last_dest: Endpoint | None,
    last_dest_adb: str | None,
    last_mtp_dest: str,
) -> tuple[list[str], Endpoint, str | None] | None:
    """Ask what to skip, then where to copy to. None means go back to choosing the source.

    A failed destination (no phone connected, nothing picked) only repeats the
    destination question, and Back from it returns to the skip question with the
    earlier skips kept, so nothing already chosen is lost.
    """
    ignore_prefixes: list[str] = []
    while True:
        ignore_mode = prompt_ignore_mode()
        if ignore_mode == "back":
            return None
        if ignore_mode == "ignore":
            chosen = prompt_ignore_folders(source, source_adb, initial=ignore_prefixes)
            if chosen is None:
                continue
            ignore_prefixes = chosen
        else:
            ignore_prefixes = []

        while True:
            dest: Endpoint | None
            dest_adb: str | None
            if last_dest and last_dest.path:
                reuse = prompt_reuse_dest(last_dest)
                if reuse == "back":
                    break
                if reuse == "same":
                    dest, dest_adb = last_dest, last_dest_adb
                else:
                    dest, dest_adb = _prompt_endpoint("destination", allow_back=True, start_mtp=last_mtp_dest)
            else:
                dest, dest_adb = _prompt_endpoint("destination", allow_back=True, start_mtp=last_mtp_dest)
            if dest is None:
                break  # Back: return to the skip question
            if not dest.path:
                ui.warn("No destination chosen. Your source and skipped items are kept, so pick the destination again.")
                last_dest = None  # don't offer a destination that just failed
                continue
            ui.info(f"Dest:   {ui.format_endpoint(dest)}")
            return ignore_prefixes, dest, dest_adb


def main() -> None:
    run_id = datetime.now().strftime("%d %B %Y - %H:%M:%S")
    ui.header("FileSync", run_id)
    ui.hint("Copy files phone ↔ PC and keep original timestamps.")

    last_dest: Endpoint | None = None
    last_dest_adb: str | None = None
    last_mtp_source = recall("phone_source") or settings.PHONE_ROOT
    last_mtp_dest = recall("phone_destination") or settings.PHONE_ROOT

    retry_job: dict | None = None
    saved_job = load_job()
    if saved_job is not None:
        choice = prompt_resume(saved_job)
        if choice == "retry":
            retry_job = saved_job
        elif choice == "forget":
            clear_job()
            ui.info("Forgot it.")

    while True:
        resumed = None
        retry_text: str | None = None
        if retry_job is not None:
            resumed = resume_job(retry_job)
            retry_job = None
        if resumed is not None:
            source, dest, adb, ignore_prefixes, prefix = resumed
            source_adb = dest_adb = adb
            ui.info(f"Source: {ui.format_endpoint(source)}")
            ui.info(f"Dest:   {ui.format_endpoint(wrapped_dest(dest, prefix))}")
            last_dest, last_dest_adb = dest, dest_adb
        else:
            source, source_adb = _prompt_endpoint("source", start_mtp=last_mtp_source)
            if source is None or not source.path:
                ui.warn("Invalid directories selected, please try again.")
                continue
            ui.info(f"Source: {ui.format_endpoint(source)}")
            if source.kind == "mtp":
                last_mtp_source = source.path
                remember("phone_source", source.path)

            picked = choose_skips_and_destination(source, source_adb, last_dest, last_dest_adb, last_mtp_dest)
            if picked is None:
                continue
            ignore_prefixes, dest, dest_adb = picked
            last_dest = dest
            last_dest_adb = dest_adb
            if dest.kind == "mtp":
                last_mtp_dest = dest.path
                remember("phone_destination", dest.path)

        if resumed is None:
            prefix = dest_prefix_for(source)
            if source.kind == "local" and dest.kind == "mtp" and load_manifest(source.path) is None:
                ui.warn(
                    "No .filesync-manifest.json in this PC folder. "
                    "Using Windows file dates as fallback."
                )
            adb = dest_adb or source_adb
            if (source.kind == "mtp" or dest.kind == "mtp") and adb is None:
                adb = resolve_adb_or_prompt()
                if adb is None:
                    continue
            prefix = prompt_dest_folder(dest, prefix, adb)
            if prefix is None:
                continue
        ui.hint("Counting files and size…")
        stats = source_job_stats(
            source, adb, ignore_prefixes, dest=dest, dest_prefix=prefix
        )
        removed, freed = remove_stale_partials(dest, prefix, adb, stats.get("stale_partials") or {})
        if removed:
            ui.info(
                f"Removed {removed:,} unusable half-copied file{'s' if removed != 1 else ''} "
                f"({ui.format_size(freed)}) from an earlier attempt. Finished files are kept."
            )
        need = int(stats.get("copy_bytes") or 0)
        space = None
        if need > 0:
            space = check_dest_space(dest.kind, dest.path, dest.device, adb, need)
        decision = confirm_copy(
            source,
            wrapped_dest(dest, prefix),
            ignored=ignore_prefixes,
            stats=stats,
            space=space,
            space_unknown=need > 0 and space is None,
        )
        if decision == "back":
            continue
        if decision == "cancel":
            ui.warn("Cancelled.")
        else:
            try:
                counts = run_once(
                    source,
                    dest,
                    adb,
                    dest_prefix=prefix,
                    ignore_prefixes=ignore_prefixes,
                    planned=stats,
                )
                last_dest = dest
                last_dest_adb = dest_adb
            except Exception as exc:
                get_logger().exception("Error during sync")
                ui.error(f"Error during sync: {exc}")
                counts = {
                    "copied": 0,
                    "skipped": 0,
                    "failed": 0,
                    "ignored": 0,
                    "copied_bytes": 0,
                    "skipped_bytes": 0,
                    "failed_bytes": 0,
                    "stopped": False,
                    "error": str(exc),
                    "elapsed_seconds": 0.0,
                }
            ui.summary(counts)
            record_result(source, dest, prefix, ignore_prefixes, counts)
            if needs_retry(counts):
                retry_text = retry_label(int(counts.get("failed") or 0), bool(counts.get("stopped")))

        action = prompt_next(retry=retry_text)
        if action == "retry":
            retry_job = load_job()
            continue
        if action == "quit":
            break


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        ui.warn("\nCancelled.")
        sys.exit(130)
    except Exception:
        get_logger().exception("Unexpected error")
        ui.error(
            "FileSync hit an unexpected error. Details are in "
            f"{os.path.join(settings.LOG_DIR, settings.LOG_FILENAME)}"
        )
        sys.exit(1)
