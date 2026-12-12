from __future__ import annotations

import glob
import ntpath
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import threading

from filesync.paths import normalize_relpath
from filesync.sizes import parse_du_sk



def default_adb_path(env=None) -> str:
    """Android Studio's default Windows platform-tools location.

    Built from ``%LOCALAPPDATA%`` (falling back to ``%USERPROFILE%``) so no
    user name is hardcoded.
    """
    env = os.environ if env is None else env
    base = env.get("LOCALAPPDATA")
    if not base:
        home = env.get("USERPROFILE") or os.path.expanduser("~")
        base = ntpath.join(home, "AppData", "Local")
    return ntpath.join(base, "Android", "Sdk", "platform-tools", "adb.exe")


def is_wsl(env=None, platform: str | None = None) -> bool:
    """True when running inside Windows Subsystem for Linux."""
    env = os.environ if env is None else env
    platform = sys.platform if platform is None else platform
    if platform != "linux":
        return False
    if env.get("WSL_DISTRO_NAME") or env.get("WSL_INTEROP"):
        return True
    try:
        with open("/proc/version", encoding="utf-8") as handle:
            return "microsoft" in handle.read().lower()
    except OSError:
        return False


WSL_WINDOWS_SDK_GLOB = "/mnt/c/Users/*/AppData/Local/Android/Sdk/platform-tools/adb.exe"


def default_adb_candidates(
    env=None, platform: str | None = None, wsl: bool | None = None, globber=glob.glob
) -> list[str]:
    """Likely ``adb`` locations for this OS, most specific first.

    ``ANDROID_HOME`` / ``ANDROID_SDK_ROOT`` win, then the Android Studio
    default for the platform. Under WSL the Windows ``adb.exe`` is preferred
    because a Linux ``adb`` inside WSL cannot see USB phones.
    """
    env = os.environ if env is None else env
    platform = sys.platform if platform is None else platform
    wsl = is_wsl(env, platform) if wsl is None else wsl
    windows = platform == "win32"
    exe = "adb.exe" if windows else "adb"
    join = ntpath.join if windows else posixpath.join
    candidates: list[str] = []
    for var in ("ANDROID_HOME", "ANDROID_SDK_ROOT"):
        root = env.get(var)
        if root:
            candidates.append(join(root, "platform-tools", exe))
    if windows:
        candidates.append(default_adb_path(env))
        return candidates
    if wsl:
        candidates.extend(sorted(globber(WSL_WINDOWS_SDK_GLOB)))
    home = env.get("HOME") or os.path.expanduser("~")
    if platform == "darwin":
        candidates.append(posixpath.join(home, "Library", "Android", "sdk", "platform-tools", exe))
    else:
        candidates.append(posixpath.join(home, "Android", "Sdk", "platform-tools", exe))
    return candidates


def windows_path_to_wsl(path: str) -> str:
    """``C:\\Users\\me\\adb.exe`` -> ``/mnt/c/Users/me/adb.exe`` (no-op for other paths)."""
    match = re.match(r"^([A-Za-z]):[\\/](.*)$", path or "")
    if not match:
        return path
    return f"/mnt/{match.group(1).lower()}/" + match.group(2).replace("\\", "/")


def _needs_windows_paths(adb: str, host_is_windows: bool | None = None) -> bool:
    """A Windows ``adb.exe`` launched from WSL needs Windows-style local paths."""
    host_is_windows = os.name == "nt" if host_is_windows is None else host_is_windows
    return not host_is_windows and (adb or "").lower().endswith(".exe")


def local_path_for_adb(adb: str, path: str, convert=None, host_is_windows: bool | None = None) -> str:
    """Local file path in the form ``adb`` expects (``wslpath -w`` for adb.exe under WSL)."""
    if not _needs_windows_paths(adb, host_is_windows):
        return path
    if convert is None:
        def convert(value: str) -> str:
            return subprocess.check_output(["wslpath", "-w", value], encoding="utf-8").strip()
    try:
        return convert(path) or path
    except (OSError, subprocess.CalledProcessError):
        return path


def resolve_adb_path(
    env=None, which=None, exists=None, platform: str | None = None, wsl: bool | None = None, globber=glob.glob
) -> str:
    env = os.environ if env is None else env
    which = shutil.which if which is None else which
    exists = os.path.exists if exists is None else exists
    tried = []
    env_path = env.get("ADB_PATH")
    if env_path:
        tried.append(env_path)
        if exists(env_path):
            return env_path
    for candidate in default_adb_candidates(env, platform, wsl, globber):
        tried.append(candidate)
        if exists(candidate):
            return candidate
    in_wsl = is_wsl(env, platform) if wsl is None else wsl
    on_path = (which("adb.exe") if in_wsl else None) or which("adb")
    if on_path:
        tried.append(on_path)
        return on_path
    raise FileNotFoundError(
        "ADB not found. Tried: " + ", ".join(tried) + ". Set ADB_PATH or install platform-tools."
    )


def parse_devices(output: str) -> list[tuple[str, str | None]]:
    devices = []
    for line in output.splitlines()[1:]:
        line = line.strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 2 or parts[1] != "device":
            continue
        serial = parts[0]
        model = None
        for part in parts[2:]:
            if part.startswith("model:"):
                model = part.split(":", 1)[1]
        devices.append((serial, model))
    return devices


def list_files_from_find(output: str, root: str) -> list[str]:
    files = []
    for line in output.splitlines():
        line = line.strip()
        if not line:
            continue
        files.append(normalize_relpath(line, root=root))
    return [path for path in files if path]


def run_shell(adb: str, serial: str, args: list[str]) -> subprocess.CompletedProcess:
    """Run a command on the device as a single `adb shell` string.

    `adb shell` concatenates extra argv with spaces and does not preserve
    argument boundaries. Passing ``sh -c SCRIPT`` as three argv entries
    becomes ``sh -c ls '/sdcard/'`` on the device, so ``-c`` only sees
    ``ls`` and lists ``/`` (Android root) instead of the intended folder.
    """
    if len(args) >= 3 and args[0] == "sh" and args[1] == "-c":
        remote = args[2]
    else:
        remote = " ".join(shlex.quote(part) for part in args)
    return subprocess.run(
        [adb, "-s", serial, "shell", remote],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )


def build_shell_command(*parts: str) -> list[str]:
    """Build a `run_shell` argv that quotes every part into a single `sh -c`
    string.

    `adb shell` joins the argv it is given with plain spaces before the
    remote shell sees it, so any part (typically a remote path) containing
    a space or shell metacharacter would otherwise be split into multiple
    arguments on the device. Quoting each part with `shlex.quote` and
    running it through one `sh -c` string keeps each part intact.
    """
    return ["sh", "-c", " ".join(shlex.quote(part) for part in parts)]


def list_remote_files(adb: str, serial: str, root: str) -> list[str]:
    command = f"find {shlex.quote(root)} -type f 2>/dev/null"
    result = run_shell(adb, serial, ["sh", "-c", command])
    return list_files_from_find(result.stdout or "", root)


def ensure_remote_parent(adb: str, serial: str, remote_file: str) -> None:
    """Create the parent directory of a remote file (`mkdir -p`)."""
    parent = posixpath.dirname((remote_file or "").rstrip("/"))
    if not parent or parent == "/":
        return
    run_shell(adb, serial, build_shell_command("mkdir", "-p", parent))


_active_transfers: set[subprocess.Popen] = set()
_active_lock = threading.Lock()


def terminate_active_transfers() -> None:
    """Kill every running ``adb push``/``pull`` so a cancelled copy stops promptly."""
    with _active_lock:
        procs = list(_active_transfers)
    for proc in procs:
        try:
            proc.terminate()
        except OSError:
            pass


def _run_transfer(argv: list[str]) -> None:
    """Run adb push/pull without printing raw byte counts to the console.

    The process is tracked so ``terminate_active_transfers`` can stop it on Ctrl+C.
    """
    proc = subprocess.Popen(
        argv,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    with _active_lock:
        _active_transfers.add(proc)
    try:
        stdout, stderr = proc.communicate()
    except BaseException:
        # Like subprocess.run: never leave adb running if we are interrupted (Ctrl+C).
        proc.kill()
        proc.wait()
        raise
    finally:
        with _active_lock:
            _active_transfers.discard(proc)
    if proc.returncode != 0:
        raise subprocess.CalledProcessError(proc.returncode, argv, output=stdout, stderr=stderr)


def push(adb: str, serial: str, local: str, remote: str) -> None:
    _run_transfer([adb, "-s", serial, "push", local_path_for_adb(adb, local), remote])


def pull(adb: str, serial: str, remote: str, local: str) -> None:
    _run_transfer([adb, "-s", serial, "pull", remote, local_path_for_adb(adb, local)])


def remove_remote(adb: str, serial: str, remote: str) -> None:
    run_shell(adb, serial, build_shell_command("rm", "-f", remote))


def rename_remote(adb: str, serial: str, src: str, dst: str) -> None:
    result = run_shell(adb, serial, build_shell_command("mv", src, dst))
    if result.returncode != 0:
        raise OSError((result.stderr or result.stdout or "mv failed").strip())


def remote_exists(adb: str, serial: str, remote: str) -> bool:
    result = run_shell(adb, serial, build_shell_command("ls", remote))
    text = (result.stderr or "") + (result.stdout or "")
    return "No such file or directory" not in text


def remote_size(adb: str, serial: str, remote: str) -> int | None:
    result = run_shell(adb, serial, build_shell_command("stat", "-c", "%s", remote))
    text = (result.stdout or "").strip()
    if text.isdigit():
        return int(text)
    return None


def remote_tree_bytes(adb: str, serial: str, remote: str) -> int | None:
    """Folder total from `du -sk`, or None if du fails."""
    result = run_shell(adb, serial, build_shell_command("du", "-sk", remote))
    if result.returncode != 0:
        return None
    sizes = parse_du_sk(result.stdout or "")
    key = (remote or "").rstrip("/")
    if key in sizes:
        return sizes[key]
    if sizes:
        return next(iter(sizes.values()))
    return None
