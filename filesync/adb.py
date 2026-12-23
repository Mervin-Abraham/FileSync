from __future__ import annotations

import glob
import ntpath
import os
import posixpath
import shlex
import shutil
import subprocess
import sys
import threading

from filesync import settings
from filesync.control import control
from filesync.paths import normalize_relpath, windows_path_to_wsl
from filesync.sizes import parse_du_sk, parse_stat_paths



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
    if wsl and settings.WSL_ADB_GLOB:
        candidates.extend(sorted(globber(settings.WSL_ADB_GLOB)))
    home = env.get("HOME") or os.path.expanduser("~")
    if platform == "darwin":
        candidates.append(posixpath.join(home, "Library", "Android", "sdk", "platform-tools", exe))
    else:
        candidates.append(posixpath.join(home, "Android", "Sdk", "platform-tools", exe))
    return candidates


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
    if platform != "win32":
        cleaned = windows_path_to_wsl(cleaned)  # C:\platform-tools typed inside WSL -> /mnt/c/platform-tools
    if not isdir(cleaned) and not exists(cleaned) and exists(cleaned + ".exe"):
        cleaned += ".exe"
    if isdir(cleaned):
        for name in (exe, "adb.exe"):
            candidate = os.path.join(cleaned, name)
            if exists(candidate):
                return candidate
        return None
    return cleaned if exists(cleaned) else None


def local_path_for_adb(adb: str, path: str, convert=None, host_is_windows: bool | None = None) -> str:
    """Local file path in the form ``adb`` expects (``wslpath -w`` for adb.exe under WSL)."""
    host_is_windows = os.name == "nt" if host_is_windows is None else host_is_windows
    if host_is_windows or not (adb or "").lower().endswith(".exe"):
        return path  # only a Windows adb.exe launched from WSL needs Windows-style paths
    if convert is None:
        def convert(value: str) -> str:
            return subprocess.check_output(["wslpath", "-w", value], encoding="utf-8").strip()
    try:
        return convert(path) or path
    except (OSError, subprocess.CalledProcessError):
        return path


def resolve_adb_path(
    env=None,
    which=None,
    exists=None,
    platform: str | None = None,
    wsl: bool | None = None,
    globber=glob.glob,
    adb_path: str | None = None,
) -> str:
    """Find adb: the ADB_PATH setting first, then the usual install folders, then PATH."""
    env = os.environ if env is None else env
    which = shutil.which if which is None else which
    exists = os.path.exists if exists is None else exists
    tried = []
    configured = settings.ADB_PATH if adb_path is None else adb_path
    if configured:
        tried.append(configured)
        if exists(configured):
            return configured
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
        "ADB not found. Tried: " + ", ".join(tried) + ". Set ADB_PATH in localsettings.py or install platform-tools."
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


def looks_like_connection_loss(message: str) -> bool:
    """True if an adb error message means the phone went away (cable, offline, unauthorized)."""
    lowered = (message or "").lower()
    return any(
        hint in lowered
        for hint in (
            "no devices",
            "device offline",
            "device not found",
            "error: closed",
            "protocol fault",
            "unauthorized",
            "device still authorizing",
            "failed to get feature set",
        )
    )


class AdbTransferError(subprocess.CalledProcessError):
    """``adb push``/``pull`` failed. The message carries adb's own reason."""

    def __str__(self) -> str:
        verb = self.cmd[3] if isinstance(self.cmd, (list, tuple)) and len(self.cmd) > 3 else "transfer"
        # adb's most useful line: the last one that mentions an error, else the last line
        lines = [ln.strip() for ln in ((self.stderr or "") + "\n" + (self.output or "")).splitlines() if ln.strip()]
        errors = [ln for ln in lines if "error" in ln.lower() or "failed" in ln.lower()]
        detail = (errors or lines or [""])[-1][:300] or f"exit status {self.returncode}"
        return f"adb {verb} failed: {detail}"


def _run_transfer(argv: list[str], stdin=None, stdout=None) -> None:
    """Run adb push/pull without printing raw byte counts to the console.

    The process is tracked so ``terminate_active_transfers`` can stop it on Ctrl+C
    or pause. ``stdin`` / ``stdout`` may be open binary files (resume transfers).
    """
    proc = subprocess.Popen(
        argv,
        stdin=stdin,
        stdout=stdout if stdout is not None else subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=stdout is None,
        encoding="utf-8" if stdout is None else None,
        errors="replace" if stdout is None else None,
    )
    with _active_lock:
        _active_transfers.add(proc)
    try:
        if control.paused:  # a pause arrived just before this process was tracked
            proc.kill()
        out, err = proc.communicate()
    except BaseException:
        # Like subprocess.run: never leave adb running if we are interrupted (Ctrl+C).
        proc.kill()
        proc.wait()
        raise
    finally:
        with _active_lock:
            _active_transfers.discard(proc)
    if proc.returncode != 0:
        if isinstance(err, bytes):
            err = err.decode("utf-8", "replace")
        raise AdbTransferError(proc.returncode, argv, output=out if isinstance(out, str) else "", stderr=err)


control.set_killer(terminate_active_transfers)


def push(adb: str, serial: str, local: str, remote: str) -> None:
    _run_transfer([adb, "-s", serial, "push", local_path_for_adb(adb, local), remote])


def pull(adb: str, serial: str, remote: str, local: str) -> None:
    _run_transfer([adb, "-s", serial, "pull", remote, local_path_for_adb(adb, local)])


def push_from_offset(adb: str, serial: str, local: str, remote: str, offset: int) -> None:
    """Append ``local[offset:]`` to a phone file, so a half-copied push can continue.

    ``adb push`` cannot start in the middle of a file, so the rest is streamed
    into ``cat >>`` through ``adb exec-in``. The phone file must already hold
    exactly the first ``offset`` bytes.
    """
    with open(local, "rb") as handle:
        handle.seek(offset)
        _run_transfer([adb, "-s", serial, "exec-in", f"cat >> {shlex.quote(remote)}"], stdin=handle)


def pull_from_offset(adb: str, serial: str, remote: str, local: str, offset: int) -> None:
    """Append ``remote[offset:]`` to a PC file, so a half-copied pull can continue.

    The PC file is cut to exactly ``offset`` bytes first, then the rest is read
    with ``adb exec-out tail -c +N`` (1-based).
    """
    with open(local, "r+b") as handle:
        handle.truncate(offset)
    with open(local, "ab") as handle:
        _run_transfer(
            [adb, "-s", serial, "exec-out", f"tail -c +{offset + 1} {shlex.quote(remote)}"],
            stdout=handle,
        )


def truncate_remote(adb: str, serial: str, remote: str, size: int) -> bool:
    """Cut a phone file to ``size`` bytes. True if the phone confirms the new size."""
    quoted = shlex.quote(remote)
    script = f"truncate -s {int(size)} {quoted} 2>/dev/null || dd if=/dev/null of={quoted} bs=1 seek={int(size)} count=0 2>/dev/null"
    run_shell(adb, serial, ["sh", "-c", script])
    return remote_size(adb, serial, remote) == size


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


def remote_dir_exists(adb: str, serial: str, remote: str) -> bool | None:
    """True/False if the phone folder exists, None if the phone could not answer.

    adb itself also exits with 1 when no phone is connected, so the answer is read
    from a marker the shell prints, never from the exit status.
    """
    script = f"if [ -d {shlex.quote(remote)} ]; then echo FILESYNC_DIR_YES; else echo FILESYNC_DIR_NO; fi"
    result = run_shell(adb, serial, ["sh", "-c", script])
    output = result.stdout or ""
    if "FILESYNC_DIR_YES" in output:
        return True
    if "FILESYNC_DIR_NO" in output:
        return False
    return None


def devices_output(adb: str) -> str:
    """Raw ``adb devices -l`` text. Raises CalledProcessError, OSError or TimeoutExpired if adb fails."""
    return subprocess.check_output([adb, "devices", "-l"], encoding="utf-8", errors="replace", timeout=settings.ADB_DEVICES_TIMEOUT)


def online_serials(adb: str) -> set[str]:
    """Serials of phones adb currently sees as ready. Empty if adb can't be run."""
    try:
        return {serial for serial, _model in parse_devices(devices_output(adb))}
    except (subprocess.SubprocessError, OSError):
        return set()


def list_remote_file_sizes(adb: str, serial: str, root: str) -> dict[str, int] | None:
    """{relative path: bytes} of every file under a phone folder, or None if it can't be read."""
    result = run_shell(
        adb,
        serial,
        build_shell_command("find", root, "-type", "f", "-exec", "stat", "-c", "%s %n", "{}", "+"),
    )
    output = result.stdout or ""
    if result.returncode != 0 and not output.strip():
        return None
    return {normalize_relpath(path, root=root): size for path, size in parse_stat_paths(output)}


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
