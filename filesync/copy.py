from __future__ import annotations

import logging
import os
import posixpath
import shlex
import shutil
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, replace
from typing import Callable

from filesync.adb import (
    AdbTransferError,
    build_shell_command,
    pull_from_offset,
    push_from_offset,
    truncate_remote,
    ensure_remote_parent,
    list_remote_files,
    list_remote_file_sizes,
    looks_like_connection_loss,
    online_serials,
    pull,
    push,
    remote_exists,
    remove_remote,
    rename_remote,
    remote_size,
    remote_tree_bytes,
    run_shell,
    terminate_active_transfers,
)
from filesync.manifest import (
    MANIFEST_NAME,
    FileRecord,
    Manifest,
    _replace_with_retry,
    empty_manifest,
    load_manifest,
    record_for,
    save_manifest,
    upsert_file,
)
from filesync.control import KeyListener, control
from filesync.paths import folder_basename, is_ignored, join_relpath, natural_key, normalize_relpath
from filesync.sizes import parse_stat_paths, local_tree_size
from filesync.times import (
    FileTimes,
    read_android_times,
    read_local_times,
    write_android_times,
    write_local_times,
)
from filesync.tuner import (
    ADJUST_EVERY,
    AdaptiveLimiter,
    MIN_COPY_JOBS,
    copy_jobs_mode,
    probe_optimal_jobs,
    should_probe,
)
from filesync.ui import error as ui_error, hint as ui_hint, info as ui_info, sync_progress, warn as ui_warn


@dataclass
class Endpoint:
    kind: str
    path: str
    device: str | None = None


def same_size(dest_size: int | None, source_size: int) -> bool:
    return dest_size is not None and dest_size == source_size


def _local_path(endpoint: Endpoint, relpath: str) -> str:
    return os.path.join(endpoint.path, *relpath.split("/"))


def _remote_path(root: str, relpath: str) -> str:
    return posixpath.join(root.rstrip("/") or "/", relpath)


def list_source_files(source: Endpoint, adb: str | None) -> list[str]:
    if source.kind == "local":
        files = []
        for dirpath, _dirnames, filenames in os.walk(source.path):
            for filename in filenames:
                if filename == MANIFEST_NAME:
                    continue
                full_path = os.path.join(dirpath, filename)
                files.append(normalize_relpath(full_path, root=source.path))
        return sorted(files, key=natural_key)
    return sorted(list_remote_files(adb, source.device, source.path), key=natural_key)


def source_size(source: Endpoint, relpath: str, adb: str | None) -> int:
    if source.kind == "local":
        return os.path.getsize(_local_path(source, relpath))
    remote = _remote_path(source.path, relpath)
    size = remote_size(adb, source.device, remote)
    return size if size is not None else 0


def dest_size(dest: Endpoint, relpath: str, adb: str | None) -> int | None:
    if dest.kind == "local":
        local_path = _local_path(dest, relpath)
        if not os.path.exists(local_path):
            return None
        return os.path.getsize(local_path)
    remote = _remote_path(dest.path, relpath)
    if not remote_exists(adb, dest.device, remote):
        return None
    return remote_size(adb, dest.device, remote)


def capture_record(source: Endpoint, relpath: str, adb: str | None) -> FileRecord:
    """Capture size/times for a source file.

    Missing Android timestamps no longer abort the copy. Bytes still
    transfer; `times_known=False` so we do not stamp 1970 or write fake
    times into the dest manifest.
    """
    size = source_size(source, relpath, adb)
    if source.kind == "local":
        times = read_local_times(_local_path(source, relpath))
        return FileRecord(size=size, mtime=times.mtime, atime=times.atime, birth=times.birth)
    remote = _remote_path(source.path, relpath)
    times = read_android_times(adb, source.device, remote)
    if times is None:
        return FileRecord(size=size, mtime=0, atime=0, birth=0, times_known=False)
    return FileRecord(size=size, mtime=times.mtime, atime=times.atime, birth=times.birth)


PHONE_BACKUP_ROOT_DIRS = frozenset(
    {
        "DCIM",
        "Pictures",
        "Download",
        "Downloads",
        "Documents",
        "Movies",
        "Music",
        "Recordings",
        "Notifications",
        "Ringtones",
        "Alarms",
        "Podcasts",
        "Audiobooks",
    }
)


def looks_like_phone_backup_root(path: str) -> bool:
    """True when this PC folder looks like hop-1 output (DCIM, Pictures, …)."""
    try:
        names = os.listdir(path)
    except OSError:
        return False
    for name in names:
        if name not in PHONE_BACKUP_ROOT_DIRS:
            continue
        if os.path.isdir(os.path.join(path, name)):
            return True
    return False


def dest_prefix_for(source: Endpoint) -> str:
    """Folder name to nest under dest, or empty when wrapping would break hop 2 / phone root."""
    if source.kind == "local" and (
        load_manifest(source.path) is not None or looks_like_phone_backup_root(source.path)
    ):
        return ""
    name = folder_basename(source.path)
    if source.kind == "mtp" and name in ("", "sdcard"):
        return ""
    return name


PARTIAL_SUFFIX = ".filesync.partial"


def _partial_path(path: str) -> str:
    return path + PARTIAL_SUFFIX


def _remove_if_exists(path: str) -> None:
    try:
        if os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def _verify_local_size(path: str, expected_size: int | None) -> None:
    if expected_size is None or expected_size < 0:
        return
    actual = os.path.getsize(path)
    if actual != expected_size:
        raise OSError(f"size mismatch after copy: expected {expected_size}, got {actual}")


def _verify_remote_size(adb: str, serial: str, remote: str, expected_size: int | None) -> None:
    if expected_size is None or expected_size < 0:
        return
    actual = remote_size(adb, serial, remote)
    if actual is None:
        return
    if actual != expected_size:
        raise OSError(f"size mismatch after copy: expected {expected_size}, got {actual}")


RESUME_ALIGN = 1024 * 1024


def _resume_offset(partial_size: int | None, expected_size: int | None) -> int:
    """Where to continue a half-copied file, or 0 to start over.

    A whole number of MiB below what is on disk, so a torn last write is dropped.
    A partial that already has every byte is kept as is (it only needs renaming).
    """
    if not partial_size or not expected_size or partial_size > expected_size:
        return 0
    if partial_size == expected_size:
        return expected_size
    return ((partial_size - 1) // RESUME_ALIGN) * RESUME_ALIGN


def _keeps_partial(exc: BaseException) -> bool:
    """Pause, Ctrl+C and a lost phone leave a half-copied file to resume; real errors remove it."""
    return (
        control.paused
        or isinstance(exc, KeyboardInterrupt)
        or looks_like_connection_loss(str(exc))
    )


def _abort_if_stopped(stop: threading.Event | None) -> None:
    if stop is not None and stop.is_set():
        raise KeyboardInterrupt()


def _cleanup_incomplete_transfer(dest: Endpoint, dest_relpath: str, adb: str | None) -> None:
    if dest.kind == "local":
        _remove_if_exists(_partial_path(_local_path(dest, dest_relpath)))
        return
    remote = _partial_path(_remote_path(dest.path, dest_relpath))
    if adb and dest.device:
        remove_remote(adb, dest.device, remote)


PROGRESS_POLL_SECONDS = 1.0


class _SizeWatcher:
    """Poll a growing partial file and report its size while a transfer runs.

    ``adb push``/``pull`` output is captured, so without this the dashboard
    only learns about a file once it has fully finished (a single large file
    shows 0 B and no speed until the very end).
    """

    def __init__(self, get_size: Callable[[], int | None], on_progress: Callable[[int], None] | None):
        self._get_size = get_size
        self._on_progress = on_progress
        self._done = threading.Event()
        self._thread: threading.Thread | None = None

    def __enter__(self):
        if self._on_progress is not None:
            self._thread = threading.Thread(target=self._run, daemon=True)
            self._thread.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        self._done.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
        return False

    def _run(self) -> None:
        while not self._done.wait(PROGRESS_POLL_SECONDS):
            try:
                size = self._get_size()
            except Exception:
                continue
            if size is not None and not self._done.is_set():
                self._on_progress(size)


def copy_bytes(
    source: Endpoint,
    dest: Endpoint,
    relpath: str,
    adb: str | None,
    dest_relpath: str | None = None,
    ensure_dirs: bool = True,
    expected_size: int | None = None,
    stop: threading.Event | None = None,
    on_progress: Callable[[int], None] | None = None,
) -> int:
    """Copy file bytes without exposing a truncated file at the final path.

    Data is written to a sibling ``*.filesync.partial`` path first, first byte to
    last. The destination file is only replaced once the transfer completes and
    the byte count matches the source. A real error removes the partial file and
    leaves any previous good copy untouched. Pause, Ctrl+C and a lost phone keep
    it, and the next call continues from where it stopped (phone routes only).
    Returns how many bytes were already there and did not need sending again.
    """
    dest_relpath = relpath if dest_relpath is None else dest_relpath
    resumed = 0
    if source.kind == "local" and dest.kind == "local":
        src_path = _local_path(source, relpath)
        dst_path = _local_path(dest, dest_relpath)
        partial = _partial_path(dst_path)
        _remove_if_exists(partial)
        try:
            if ensure_dirs:
                os.makedirs(os.path.dirname(dst_path), exist_ok=True)
            shutil.copy2(src_path, partial)
            _abort_if_stopped(stop)
            _verify_local_size(partial, expected_size)
            _replace_with_retry(partial, dst_path)
            partial = ""
        except BaseException:
            if partial:
                _remove_if_exists(partial)
            raise
    elif source.kind == "local" and dest.kind == "mtp":
        remote = _remote_path(dest.path, dest_relpath)
        remote_partial = _partial_path(remote)
        ensure_remote_parent(adb, dest.device, remote)
        offset = _resume_offset(remote_size(adb, dest.device, remote_partial), expected_size)
        if offset and offset < (expected_size or 0) and not truncate_remote(adb, dest.device, remote_partial, offset):
            offset = 0
        try:
            resumed = offset
            if offset and offset < (expected_size or 0):
                try:
                    with _SizeWatcher(lambda: remote_size(adb, dest.device, remote_partial), on_progress):
                        push_from_offset(adb, dest.device, _local_path(source, relpath), remote_partial, offset)
                except AdbTransferError as exc:
                    if _keeps_partial(exc):
                        raise
                    resumed = offset = 0  # continuing did not work here: send the whole file again
            if not offset:
                remove_remote(adb, dest.device, remote_partial)
                with _SizeWatcher(lambda: remote_size(adb, dest.device, remote_partial), on_progress):
                    push(adb, dest.device, _local_path(source, relpath), remote_partial)
            _abort_if_stopped(stop)
            _verify_remote_size(adb, dest.device, remote_partial, expected_size)
            rename_remote(adb, dest.device, remote_partial, remote)
        except BaseException as exc:
            if not _keeps_partial(exc):
                remove_remote(adb, dest.device, remote_partial)
            raise
    elif source.kind == "mtp" and dest.kind == "local":
        dst_path = _local_path(dest, dest_relpath)
        partial = _partial_path(dst_path)
        if ensure_dirs:
            os.makedirs(os.path.dirname(dst_path), exist_ok=True)
        has_partial = os.path.exists(partial)
        offset = _resume_offset(os.path.getsize(partial) if has_partial else None, expected_size)
        if has_partial and not offset:
            _remove_if_exists(partial)
        try:
            remote_src = _remote_path(source.path, relpath)
            resumed = offset
            if offset and offset < (expected_size or 0):
                try:
                    with _SizeWatcher(lambda: os.path.getsize(partial), on_progress):
                        pull_from_offset(adb, source.device, remote_src, partial, offset)
                except AdbTransferError as exc:
                    if _keeps_partial(exc):
                        raise
                    resumed = offset = 0  # continuing did not work here: fetch the whole file again
                    _remove_if_exists(partial)
            if not offset:
                with _SizeWatcher(lambda: os.path.getsize(partial), on_progress):
                    pull(adb, source.device, remote_src, partial)
            _abort_if_stopped(stop)
            _verify_local_size(partial, expected_size)
            _replace_with_retry(partial, dst_path)
            partial = ""
        except BaseException as exc:
            if partial and not _keeps_partial(exc):
                _remove_if_exists(partial)
            raise
    else:
        remote_dst = _remote_path(dest.path, dest_relpath)
        remote_partial = _partial_path(remote_dst)
        ensure_remote_parent(adb, dest.device, remote_dst)
        remove_remote(adb, dest.device, remote_partial)
        fd, tmp_path = tempfile.mkstemp()
        os.close(fd)
        try:
            pull(adb, source.device, _remote_path(source.path, relpath), tmp_path)
            _abort_if_stopped(stop)
            _verify_local_size(tmp_path, expected_size)
            push(adb, dest.device, tmp_path, remote_partial)
            _abort_if_stopped(stop)
            _verify_remote_size(adb, dest.device, remote_partial, expected_size)
            rename_remote(adb, dest.device, remote_partial, remote_dst)
        except BaseException:
            remove_remote(adb, dest.device, remote_partial)
            raise
        finally:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
    return resumed


def apply_times(dest: Endpoint, relpath: str, record: FileRecord, adb: str | None) -> None:
    times = FileTimes(mtime=record.mtime, atime=record.atime, birth=record.birth)
    if dest.kind == "local":
        write_local_times(_local_path(dest, relpath), times)
    else:
        remote = _remote_path(dest.path, relpath)
        write_android_times(adb, dest.device, remote, times)


def _same_endpoint(source: Endpoint, dest: Endpoint) -> bool:
    if source.kind == "local" and dest.kind == "local":
        return os.path.abspath(source.path) == os.path.abspath(dest.path)
    if source.kind == "mtp" and dest.kind == "mtp":
        return source.device == dest.device and normalize_relpath(source.path) == normalize_relpath(dest.path)
    return False


MTP_MANIFEST_DIR = "logs"
DEFAULT_COPY_JOBS = 4
MAX_COPY_JOBS = 8


def resolve_copy_jobs(env: dict | None = None) -> int:
    """Fixed worker count, or default when auto-tuning is enabled."""
    fixed, _auto = copy_jobs_mode(env)
    return fixed if fixed is not None else DEFAULT_COPY_JOBS


def parallel_copy_supported(source: Endpoint, dest: Endpoint) -> bool:
    return (source.kind == "mtp" and dest.kind == "local") or (
        source.kind == "local" and dest.kind == "mtp"
    )


@dataclass
class FileOutcome:
    action: str
    relpath: str
    size: int = 0
    elapsed: float = 0.0
    error: str = ""
    resumed: int = 0  # bytes that were already on the destination and not sent again


class ManifestWriter:
    """Thread-safe manifest upserts with batched persistence."""

    def __init__(
        self,
        dest: Endpoint,
        dest_manifest: Manifest,
        mtp_manifest_dir: str,
        logger,
        persist_every: int = 25,
    ):
        self.dest = dest
        self.dest_manifest = dest_manifest
        self.mtp_manifest_dir = mtp_manifest_dir
        self.logger = logger
        self.persist_every = persist_every
        self._dirty = 0
        self._lock = threading.Lock()

    def upsert(self, dest_relpath: str, record: FileRecord) -> None:
        with self._lock:
            upsert_file(self.dest_manifest, dest_relpath, record)
            self._dirty += 1
            if self._dirty >= self.persist_every:
                self._persist_locked()

    def flush(self, force: bool = False) -> None:
        with self._lock:
            if force or self._dirty:
                self._persist_locked()

    def _persist_locked(self) -> None:
        try:
            if self.dest.kind == "local":
                save_manifest(self.dest.path, self.dest_manifest)
            else:
                os.makedirs(self.mtp_manifest_dir, exist_ok=True)
                save_manifest(self.mtp_manifest_dir, self.dest_manifest)
            self._dirty = 0
        except OSError as exc:
            self.logger.exception("Failed to save manifest")
            ui_warn(f"Could not save backup log: {exc}")


def _ensure_local_dest_dirs(dest: Endpoint, dest_prefix: str, relpaths: list[str]) -> None:
    if dest.kind != "local":
        return
    seen: set[str] = set()
    for relpath in relpaths:
        dest_relpath = join_relpath(dest_prefix, relpath)
        parent = os.path.dirname(_local_path(dest, dest_relpath))
        if not parent or parent in seen:
            continue
        os.makedirs(parent, exist_ok=True)
        seen.add(parent)


def source_work_bytes(
    source: Endpoint,
    adb: str | None,
    ignore_prefixes: list[str] | tuple[str, ...] = (),
) -> int:
    """Best-effort total bytes to consider (source tree minus skipped folders)."""
    try:
        total = _endpoint_tree_bytes(source, "", adb)
        for prefix in ignore_prefixes:
            total -= _endpoint_tree_bytes(source, prefix, adb)
        return max(0, total)
    except OSError:
        return 0


def path_bytes(source: Endpoint, rel: str, adb: str | None) -> int:
    """Total bytes of a file or folder (``rel`` relative to the source; "" is the whole source)."""
    return _endpoint_tree_bytes(source, rel, adb)


def _endpoint_tree_bytes(source: Endpoint, rel: str, adb: str | None) -> int:
    if source.kind == "local":
        path = _local_path(source, rel) if rel else source.path
        return local_tree_size(path)
    if not adb or not source.device:
        return 0
    remote = source.path if not rel else _remote_path(source.path, rel)
    return remote_tree_bytes(adb, source.device, remote) or 0


def source_file_sizes(source: Endpoint, relpaths: list[str] | set[str], adb: str | None) -> dict[str, int]:
    """{relpath: bytes} for source files (used to tell a finished copy from a different file)."""
    if source.kind == "local":
        sizes: dict[str, int] = {}
        for relpath in relpaths:
            try:
                sizes[relpath] = os.path.getsize(_local_path(source, relpath))
            except OSError:
                continue
        return sizes
    if not adb or not source.device:
        return {}
    listed = list_remote_file_sizes(adb, source.device, source.path) or {}
    wanted = set(relpaths)
    return {rel: size for rel, size in listed.items() if rel in wanted}


def scan_dest_files(dest: Endpoint, dest_prefix: str, adb: str | None) -> dict[str, int]:
    """{path relative to the copy folder: bytes} for every file already there (partials included)."""
    sizes: dict[str, int] = {}
    if dest.kind == "local":
        root = os.path.join(dest.path, dest_prefix) if dest_prefix else dest.path
        if not os.path.isdir(root):
            return sizes
        for dirpath, _dirnames, filenames in os.walk(root):
            for filename in filenames:
                if filename == MANIFEST_NAME:
                    continue
                full = os.path.join(dirpath, filename)
                try:
                    sizes[normalize_relpath(full, root=root)] = os.path.getsize(full)
                except OSError:
                    continue
        return sizes
    if not adb or not dest.device:
        return sizes
    remote = dest.path if not dest_prefix else _remote_path(dest.path, dest_prefix)
    return list_remote_file_sizes(adb, dest.device, remote) or {}


def dest_matching_bytes(
    dest: Endpoint,
    dest_prefix: str,
    source_relpaths: list[str] | set[str],
    adb: str | None,
    source_sizes: dict[str, int] | None = None,
    dest_sizes: dict[str, int] | None = None,
) -> tuple[int, int, set[str]]:
    """Source relpaths that already exist under dest with the same size as the source.

    Partial files (``*.filesync.partial``) never match: they are resumed, and a
    file that differs in size is copied again.
    """
    wanted = set(source_relpaths)
    if not wanted:
        return 0, 0, set()
    source_sizes = source_sizes or {}
    if dest_sizes is None:
        dest_sizes = scan_dest_files(dest, dest_prefix, adb)
    present = {rel: size for rel, size in dest_sizes.items() if rel in wanted}
    found = {rel for rel, size in present.items() if source_sizes.get(rel, size) == size}
    return len(found), sum(present[rel] for rel in found), found


def classify_partials(
    dest_sizes: dict[str, int],
    source_sizes: dict[str, int],
    to_copy: set[str] | list[str],
) -> tuple[dict[str, int], dict[str, int]]:
    """Split half-copied files into (resumable, stale), both {relpath: bytes on disk}.

    Resumable: belongs to a file this copy still needs and is not bigger than the
    source. Everything else (finished already, no longer wanted, too big) is stale.
    Resumable keys are the final relpath (without the partial suffix); stale keys
    keep the suffix, since that is the file to delete.
    """
    wanted = set(to_copy)
    resumable: dict[str, int] = {}
    stale: dict[str, int] = {}
    for rel, size in dest_sizes.items():
        if not rel.endswith(PARTIAL_SUFFIX):
            continue
        final = rel[: -len(PARTIAL_SUFFIX)]
        limit = source_sizes.get(final)
        if final in wanted and limit is not None and 0 < size <= limit:
            resumable[final] = size
        else:
            stale[rel] = size
    return resumable, stale


def remove_stale_partials(
    dest: Endpoint, dest_prefix: str, adb: str | None, stale: dict[str, int]
) -> tuple[int, int]:
    """Delete the given half-copied files. Returns (files removed, bytes freed); never raises."""
    removed = 0
    freed = 0
    for rel, size in stale.items():
        full_rel = join_relpath(dest_prefix, rel)
        try:
            if dest.kind == "local":
                os.remove(_local_path(dest, full_rel))
            elif adb and dest.device:
                path = _remote_path(dest.path, full_rel)
                remove_remote(adb, dest.device, path)
                if remote_size(adb, dest.device, path) is not None:
                    continue  # still there (phone busy or gone): don't claim it
            else:
                continue
        except OSError:
            continue
        removed += 1
        freed += size
    return removed, freed


def source_job_stats(
    source: Endpoint,
    adb: str | None,
    ignore_prefixes: list[str] | tuple[str, ...] = (),
    dest: Endpoint | None = None,
    dest_prefix: str = "",
) -> dict:
    """Files and bytes that will be considered, before copy starts."""
    relpaths = list_source_files(source, adb)
    ignored = 0
    kept_paths: list[str] = []
    for relpath in relpaths:
        if is_ignored(relpath, ignore_prefixes):
            ignored += 1
        else:
            kept_paths.append(relpath)
    all_paths = {normalize_relpath(path) for path in relpaths}
    file_items = [item for item in ignore_prefixes if normalize_relpath(item) in all_paths]
    folder_items = [item for item in ignore_prefixes if item not in file_items]
    nbytes = source_work_bytes(source, adb, folder_items)
    for item in file_items:  # a skipped single file: subtract its exact size
        nbytes -= source_size(source, normalize_relpath(item), adb)
    nbytes = max(0, nbytes)
    already_files = 0
    already_bytes = 0
    already_relpaths: set[str] = set()
    resumable: dict[str, int] = {}
    stale: dict[str, int] = {}
    if dest is not None:
        source_sizes = source_file_sizes(source, kept_paths, adb)
        dest_sizes = scan_dest_files(dest, dest_prefix, adb)
        already_files, already_bytes, already_relpaths = dest_matching_bytes(
            dest, dest_prefix, kept_paths, adb, source_sizes=source_sizes, dest_sizes=dest_sizes
        )
        already_bytes = min(already_bytes, nbytes)
        already_files = min(already_files, len(kept_paths))
        resumable, stale = classify_partials(
            dest_sizes, source_sizes, [path for path in kept_paths if path not in already_relpaths]
        )
    copy_relpaths = [path for path in kept_paths if path not in already_relpaths]
    resume_bytes = sum(resumable.values())
    return {
        "files": len(kept_paths),
        "ignored": ignored,
        "ignored_file_items": file_items,
        "bytes": nbytes,
        "already_files": already_files,
        "already_bytes": already_bytes,
        "copy_files": len(copy_relpaths),
        "copy_bytes": max(0, nbytes - already_bytes - resume_bytes),
        "resume_files": len(resumable),
        "resume_bytes": resume_bytes,
        "stale_partials": stale,
        "relpaths": kept_paths,
        "copy_relpaths": copy_relpaths,
    }


def _sync_one_file(
    relpath: str,
    *,
    source: Endpoint,
    dest: Endpoint,
    adb: str | None,
    dest_prefix: str,
    source_manifest: Manifest | None,
    skip_dest_size_check: bool,
    ensure_dirs: bool,
    manifest_writer: ManifestWriter | None,
    dest_manifest: Manifest,
    persist_dest_manifest: Callable[[bool], None] | None,
    stop: threading.Event | None = None,
    progress=None,
) -> FileOutcome:
    dest_relpath = join_relpath(dest_prefix, relpath)
    if control.paused:
        return FileOutcome("paused", relpath)
    try:
        captured = capture_record(source, relpath, adb)
        record = record_for(relpath, source_manifest, captured)

        if not skip_dest_size_check and same_size(dest_size(dest, dest_relpath, adb), record.size):
            if record.times_known:
                try:
                    apply_times(dest, dest_relpath, record, adb)
                except Exception:
                    pass
                if manifest_writer is not None:
                    manifest_writer.upsert(dest_relpath, record)
                else:
                    upsert_file(dest_manifest, dest_relpath, record)
                    if persist_dest_manifest is not None:
                        persist_dest_manifest(False)
            return FileOutcome("skipped", relpath, record.size)

        if progress is not None:
            progress.update_file(relpath, record.size)

        copy_started = time.perf_counter()
        resumed = copy_bytes(
            source,
            dest,
            relpath,
            adb,
            dest_relpath=dest_relpath,
            ensure_dirs=ensure_dirs,
            expected_size=record.size,
            stop=stop,
            on_progress=(lambda n: progress.update_progress(relpath, n)) if progress is not None else None,
        )
        elapsed = time.perf_counter() - copy_started

        if dest.kind == "local":
            dest_file = _local_path(dest, dest_relpath)
            if os.path.isfile(dest_file):
                record = replace(record, size=os.path.getsize(dest_file))

        if record.times_known:
            try:
                apply_times(dest, dest_relpath, record, adb)
            except Exception:
                pass
            if manifest_writer is not None:
                manifest_writer.upsert(dest_relpath, record)
            else:
                upsert_file(dest_manifest, dest_relpath, record)
                if persist_dest_manifest is not None:
                    persist_dest_manifest(False)

        return FileOutcome("copied", relpath, record.size, elapsed, resumed=resumed or 0)
    except Exception as exc:
        if control.paused:  # the transfer was ended on purpose; its half-copied file is kept
            return FileOutcome("paused", relpath)
        return FileOutcome("failed", relpath, error=str(exc))


def _apply_outcome(
    outcome: FileOutcome,
    *,
    progress,
    counts: dict,
    first_error: Callable[[str, str], None],
    logger,
) -> None:
    relpath = outcome.relpath
    if outcome.action == "paused":
        counts.setdefault("paused_paths", []).append(relpath)
        progress.clear_active(relpath)
        return
    if outcome.action == "skipped":
        counts["skipped"] += 1
        counts["skipped_bytes"] += outcome.size
        progress.record_skip(outcome.size, relpath=relpath)
        return
    if outcome.action == "failed":
        if outcome.error:
            logger.error("Failed on %s: %s", relpath, outcome.error)
        if looks_like_connection_loss(outcome.error) and not counts.get("connection_lost"):
            counts["connection_lost"] = True
            ui_error(
                "Lost the connection to the phone. Check the cable and that USB debugging is allowed, "
                "then run the same copy again. Files that finished are kept and skipped, "
                "and half-copied files continue where they stopped."
            )
        first_error(relpath, outcome.error or "copy failed")
        counts["failed"] += 1
        counts["failed_bytes"] += outcome.size
        progress.record_fail(outcome.size, relpath=relpath)
        return
    counts["copied"] += 1
    counts["copied_bytes"] += outcome.size
    progress.record_copy(relpath, outcome.size, outcome.elapsed, transferred=outcome.size - outcome.resumed)


def _benchmark_parallel_batch(
    relpaths: list[str],
    jobs: int,
    *,
    source: Endpoint,
    dest: Endpoint,
    adb: str | None,
    dest_prefix: str,
    source_manifest: Manifest | None,
    skip_dest_size_check: bool,
    manifest_writer: ManifestWriter,
    logger,
    progress=None,
    on_outcome: Callable[[FileOutcome], None] | None = None,
) -> tuple[int, float, int]:
    """Copy a batch and return (copied_bytes, elapsed_seconds, failed_count).

    These are real copies, so they report to the live dashboard through
    ``progress``. ``on_outcome`` is called for each finished file so the caller
    can count it and avoid copying the same file again.
    """
    _ensure_local_dest_dirs(dest, dest_prefix, relpaths)
    started = time.perf_counter()
    copied_bytes = 0
    failed = 0

    def worker(relpath: str) -> FileOutcome:
        return _sync_one_file(
            relpath,
            source=source,
            dest=dest,
            adb=adb,
            dest_prefix=dest_prefix,
            source_manifest=source_manifest,
            skip_dest_size_check=skip_dest_size_check,
            ensure_dirs=False,
            manifest_writer=manifest_writer,
            dest_manifest=manifest_writer.dest_manifest,
            persist_dest_manifest=None,
            progress=progress,
        )

    with ThreadPoolExecutor(max_workers=jobs) as executor:
        futures = [executor.submit(worker, relpath) for relpath in relpaths]
        try:
            for future in as_completed(futures):
                outcome = future.result()
                if on_outcome is not None:
                    on_outcome(outcome)
                if outcome.action == "copied":
                    copied_bytes += outcome.size
                elif outcome.action == "failed":
                    failed += 1
        except KeyboardInterrupt:
            for future in futures:
                future.cancel()
            terminate_active_transfers()
            raise
    return copied_bytes, time.perf_counter() - started, failed


def _run_parallel_sync(
    relpaths: list[str],
    *,
    source: Endpoint,
    dest: Endpoint,
    adb: str | None,
    dest_prefix: str,
    source_manifest: Manifest | None,
    skip_dest_size_check: bool,
    jobs: int,
    manifest_writer: ManifestWriter,
    progress,
    counts: dict,
    first_error: Callable[[str, str], None],
    logger,
    dynamic: bool = False,
) -> None:
    _ensure_local_dest_dirs(dest, dest_prefix, relpaths)
    stop = threading.Event()
    limiter = AdaptiveLimiter(jobs, minimum=MIN_COPY_JOBS, maximum=MAX_COPY_JOBS) if dynamic else None
    pool_workers = MAX_COPY_JOBS if dynamic else jobs
    tune_completed = 0
    tune_bytes = 0
    tune_started = time.perf_counter()
    prev_bps: float | None = None

    def worker(relpath: str) -> FileOutcome:
        if stop.is_set():
            return FileOutcome("failed", relpath, error="stopped")
        if limiter is not None:
            limiter.acquire()
        try:
            outcome = _sync_one_file(
                relpath,
                source=source,
                dest=dest,
                adb=adb,
                dest_prefix=dest_prefix,
                source_manifest=source_manifest,
                skip_dest_size_check=skip_dest_size_check,
                ensure_dirs=False,
                manifest_writer=manifest_writer,
                dest_manifest=manifest_writer.dest_manifest,
                persist_dest_manifest=None,
                stop=stop,
                progress=progress,
            )
            if outcome.action == "failed" and looks_like_connection_loss(outcome.error):
                stop.set()  # the phone is gone: don't start more files that can only fail
            return outcome
        except Exception as exc:
            logger.exception("Failed to copy %s", relpath)
            return FileOutcome("failed", relpath, error=str(exc))
        finally:
            if limiter is not None:
                limiter.release()

    def maybe_tune() -> None:
        nonlocal tune_completed, tune_bytes, tune_started, prev_bps
        if not dynamic or limiter is None or tune_completed < ADJUST_EVERY:
            return
        elapsed = time.perf_counter() - tune_started
        if elapsed <= 0:
            return
        bps = tune_bytes / elapsed
        if prev_bps is not None:
            if bps > prev_bps * 1.08 and limiter.limit < MAX_COPY_JOBS:
                limiter.set_limit(limiter.limit + 1)
            elif bps < prev_bps * 0.92 and limiter.limit > MIN_COPY_JOBS:
                limiter.set_limit(limiter.limit - 1)
        prev_bps = bps
        tune_completed = 0
        tune_bytes = 0
        tune_started = time.perf_counter()

    with ThreadPoolExecutor(max_workers=pool_workers) as executor:
        futures = {executor.submit(worker, relpath): relpath for relpath in relpaths}
        try:
            for future in as_completed(futures):
                outcome = future.result()
                _apply_outcome(
                    outcome,
                    progress=progress,
                    counts=counts,
                    first_error=first_error,
                    logger=logger,
                )
                if dynamic and outcome.action == "copied":
                    tune_completed += 1
                    tune_bytes += outcome.size
                    maybe_tune()
        except KeyboardInterrupt:
            stop.set()
            for future in futures:
                future.cancel()
            # Leaving the pool waits for running workers; end their adb processes
            # first so a huge in-flight file does not delay the stop.
            terminate_active_transfers()
            raise


PHONE_POLL_SECONDS = 2.0


def _wait_for_phones(
    source: Endpoint, dest: Endpoint, adb: str | None, online=online_serials, sleep=time.sleep
) -> None:
    """Block until every phone this copy uses is connected again (Ctrl+C gives up)."""
    needed = {endpoint.device for endpoint in (source, dest) if endpoint.kind == "mtp" and endpoint.device}
    if not needed or not adb:
        return
    announced = False
    while True:
        if needed <= online(adb):
            if announced:
                ui_info("Phone is back. Continuing…")
            return
        if not announced:
            ui_hint("Waiting for the phone. Plug it in and unlock it (Ctrl+C to stop).")
            announced = True
        sleep(PHONE_POLL_SECONDS)


def _wait_to_resume(source: Endpoint, dest: Endpoint, adb: str | None, progress, remaining: int) -> bool:
    """Paused: wait for the resume key, then for the phone. False if there is nothing to resume."""
    progress.set_paused(True)
    ui_warn(
        f"Paused with {remaining:,} file{'s' if remaining != 1 else ''} left. "
        "You can unplug the phone now. Press p to resume, or Ctrl+C to stop."
    )
    control.wait_for_resume()
    _wait_for_phones(source, dest, adb)
    control.finish_resume()
    progress.set_paused(False)
    ui_info("Resuming.")
    return True


def sync_directories(
    source: Endpoint,
    dest: Endpoint,
    adb: str | None,
    logger,
    mtp_manifest_dir: str = MTP_MANIFEST_DIR,
    dest_prefix: str = "",
    ignore_prefixes: list[str] | tuple[str, ...] = (),
    planned: dict | None = None,
    copy_jobs: int | None = None,
) -> dict:
    if logger is None:
        logger = logging.getLogger("filesync")

    if _same_endpoint(source, dest):
        raise ValueError("Source and destination are the same")

    planned = planned or {}
    pre_skipped = 0
    pre_skipped_bytes = 0
    if planned.get("copy_relpaths") is not None:
        relpaths = list(planned["copy_relpaths"])
        ignored_count = int(planned.get("ignored") or 0)
        pre_skipped = int(planned.get("already_files") or 0)
        pre_skipped_bytes = int(planned.get("already_bytes") or 0)
    elif planned.get("relpaths") is not None:
        relpaths = list(planned["relpaths"])
        ignored_count = int(planned.get("ignored") or 0)
    else:
        relpaths = list_source_files(source, adb)
        ignored_count = 0
        if ignore_prefixes:
            kept = []
            for relpath in relpaths:
                if is_ignored(relpath, ignore_prefixes):
                    ignored_count += 1
                else:
                    kept.append(relpath)
            relpaths = kept

    source_manifest: Manifest | None = load_manifest(source.path) if source.kind == "local" else None

    if dest.kind == "local":
        dest_manifest = load_manifest(dest.path) or empty_manifest(
            {"kind": source.kind, "path": source.path, "device": source.device}
        )
    else:
        dest_manifest = empty_manifest({"kind": source.kind, "path": source.path, "device": source.device})

    if copy_jobs is not None:
        jobs = max(1, min(int(copy_jobs), MAX_COPY_JOBS))
        auto_tune = False
    else:
        fixed_jobs, auto_tune = copy_jobs_mode()
        jobs = fixed_jobs if fixed_jobs is not None else DEFAULT_COPY_JOBS

    use_parallel = parallel_copy_supported(source, dest) and len(relpaths) > 1 and (auto_tune or jobs > 1)
    skip_dest_size_check = planned.get("copy_relpaths") is not None
    manifest_writer = ManifestWriter(dest, dest_manifest, mtp_manifest_dir, logger)

    counts = {
        "copied": 0,
        "skipped": pre_skipped,
        "failed": 0,
        "ignored": ignored_count,
        "copied_bytes": 0,
        "skipped_bytes": pre_skipped_bytes,
        "failed_bytes": 0,
        "stopped": False,
        "error": "",
        "elapsed_seconds": 0.0,
    }

    def _first_error(relpath: str, message: str) -> None:
        if counts["failed"] == 0:
            ui_error(f"First error ({relpath}): {message}")

    total_bytes = int(planned["bytes"]) if planned.get("bytes") is not None else source_work_bytes(source, adb, ignore_prefixes)
    bytes_to_copy = planned.get("copy_bytes")
    if bytes_to_copy is None:
        bytes_to_copy = total_bytes
    resume_bytes = int(planned.get("resume_bytes") or 0)
    started = time.perf_counter()

    first_round = True

    def _run_round(pending: list[str], progress) -> None:
        """Copy ``pending`` in order. A pause ends the round; unfinished files go to counts["paused_paths"]."""
        nonlocal jobs, first_round
        if dest.kind == "local":
            _ensure_local_dest_dirs(dest, dest_prefix, pending)
        if use_parallel:
            dynamic = auto_tune
            run_relpaths = pending
            if first_round and auto_tune and should_probe(len(pending), int(bytes_to_copy or 0)):
                ui_hint("Tuning parallel workers…")
                probed: set[str] = set()

                def _on_probe_outcome(outcome: FileOutcome) -> None:
                    # The probe copies real files. Count each one as it finishes
                    # and leave it out of the main run so it is not sent twice.
                    # Failed files are retried by the main run.
                    if outcome.action in ("copied", "skipped"):
                        _apply_outcome(
                            outcome,
                            progress=progress,
                            counts=counts,
                            first_error=_first_error,
                            logger=logger,
                        )
                        probed.add(outcome.relpath)
                    else:
                        progress.clear_active(outcome.relpath)

                def _probe_benchmark(batch: list[str], probe_jobs: int) -> tuple[int, float, int]:
                    return _benchmark_parallel_batch(
                        batch,
                        probe_jobs,
                        source=source,
                        dest=dest,
                        adb=adb,
                        dest_prefix=dest_prefix,
                        source_manifest=source_manifest,
                        skip_dest_size_check=skip_dest_size_check,
                        manifest_writer=manifest_writer,
                        logger=logger,
                        progress=progress,
                        on_outcome=_on_probe_outcome,
                    )

                jobs = probe_optimal_jobs(pending, _probe_benchmark)
                run_relpaths = [relpath for relpath in pending if relpath not in probed]
                ui_hint(f"Using {jobs} parallel workers (auto).")
            elif first_round and auto_tune:
                # Big files gain little from running side by side, and one at a time
                # keeps the order and makes pause/resume simple.
                jobs, dynamic = 1, False
                ui_hint("Copying one file at a time, in order (big files). Set FILESYNC_JOBS to change.")
            elif first_round and jobs > 1:
                ui_hint(f"Copying with {jobs} parallel workers (FILESYNC_JOBS).")
            first_round = False

            _run_parallel_sync(
                run_relpaths,
                source=source,
                dest=dest,
                adb=adb,
                dest_prefix=dest_prefix,
                source_manifest=source_manifest,
                skip_dest_size_check=skip_dest_size_check,
                jobs=jobs,
                manifest_writer=manifest_writer,
                progress=progress,
                counts=counts,
                first_error=_first_error,
                logger=logger,
                dynamic=dynamic,
            )
            return
        first_round = False
        for index, relpath in enumerate(pending):
            if control.paused:
                counts["paused_paths"].extend(pending[index:])
                return
            try:
                outcome = _sync_one_file(
                    relpath,
                    source=source,
                    dest=dest,
                    adb=adb,
                    dest_prefix=dest_prefix,
                    source_manifest=source_manifest,
                    skip_dest_size_check=skip_dest_size_check,
                    ensure_dirs=dest.kind != "local",
                    manifest_writer=manifest_writer,
                    dest_manifest=dest_manifest,
                    persist_dest_manifest=None,
                    progress=progress,
                )
            except Exception as exc:
                logger.exception("Failed to copy %s", relpath)
                _first_error(relpath, str(exc))
                counts["failed"] += 1
                progress.record_fail(0, relpath=relpath)
                continue
            _apply_outcome(outcome, progress=progress, counts=counts, first_error=_first_error, logger=logger)
            if counts.get("connection_lost"):
                return

    control.reset()
    ui_hint("Files are copied in order. Press p to pause, Ctrl+C to stop.")
    with sync_progress(
        relpaths,
        total_bytes=total_bytes,
        copy_bytes=int(bytes_to_copy or 0) + resume_bytes,
        resumed_bytes=resume_bytes,
    ) as progress, KeyListener():
        try:
            pending = list(relpaths)
            while pending:
                counts["paused_paths"] = []
                _run_round(pending, progress)
                paused_paths = counts["paused_paths"]
                if not (control.paused and paused_paths):
                    break
                if not _wait_to_resume(source, dest, adb, progress, len(paused_paths)):
                    break
                pending = paused_paths
        except KeyboardInterrupt:
            counts["stopped"] = True
            ui_warn("Stopped. Half-copied files are kept, so the copy can continue later.")
        except Exception as exc:
            counts["error"] = str(exc)
            logger.exception("Error during sync")
            ui_error(f"Error during sync: {exc}")
        finally:
            control.reset()
            manifest_writer.flush(force=True)

    counts.pop("paused_paths", None)
    counts["elapsed_seconds"] = time.perf_counter() - started
    return counts
