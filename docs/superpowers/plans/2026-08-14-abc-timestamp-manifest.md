# A→B→C Timestamp Manifest Implementation Plan

> **Historical plan.** The shipped code no longer hardcodes an ADB path: `filesync/adb.py` builds it from `ANDROID_HOME`, `%LOCALAPPDATA%` and OS defaults, and `.env` can set `ADB_PATH`. Snippets below show the original design.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild FileSync so any local/MTP hop copies bytes and restores original timestamps via `.filesync-manifest.json`, so old-phone → PC → new-phone looks like the files were always on C.

**Architecture:** Keep `FileSync.py` as the Windows CLI. Move real work into a `filesync/` package: path normalization, manifest, ADB, timestamp read/write, and copy/sync. Tests mock ADB and do not need a phone. Live A→B→C is a manual check after tests pass.

**Tech Stack:** Python 3.10+ (Windows Python for real runs), pytest, tqdm, pywin32 (Windows-only, lazy-imported), ADB via subprocess.

## Global Constraints

- Entry point remains `FileSync.py`; run with Windows Python (`py -3 FileSync.py`).
- Do not `adb root` or `chmod 777`.
- Do not rewrite `FileSyncLocalToMTP.py` or `FileSyncMTPToLocal.py`.
- Manifest file name is `.filesync-manifest.json` at the destination root.
- Relative paths are `/`-separated with no leading slash.
- Times are unix epoch seconds; Android birth `0` means use mtime for Windows CreationTime.
- Never parse timestamps from `ls -l`.
- `find` permission errors must not abort the job.
- Source == dest is rejected.
- Per-file copy failures: log, continue, do not record that file in the dest manifest; delete partial dest files.
- Default ADB path: `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`.
- Tests must run without a phone (`python3 -m pytest tests -v` from repo root). `win32file` is mocked or skipped when not on Windows.

---

## File structure

| File | Responsibility |
|---|---|
| `filesync/__init__.py` | Empty package marker |
| `filesync/paths.py` | `normalize_relpath` |
| `filesync/manifest.py` | Load/save/upsert `.filesync-manifest.json`; prefer source-manifest times |
| `filesync/adb.py` | Resolve ADB, devices, shell, list/push/pull/exists/size |
| `filesync/times.py` | `FileTimes`; read/write local and Android times |
| `filesync/copy.py` | `Endpoint`, skip-if-same-size, copy one file, sync directory |
| `FileSync.py` | CLI only: pick endpoints, confirm, call `sync_directories` |
| `tests/test_paths.py` | Path normalization |
| `tests/test_manifest.py` | Manifest round-trip and time preference |
| `tests/test_adb.py` | ADB path resolve and list_files with mocks |
| `tests/test_times.py` | `parse_stat_output`, local utime, Android touch command choice |
| `tests/test_copy.py` | Skip logic and local→local sync with manifest |
| `requirements.txt` | pytest, tqdm, pywin32; remove unused pyadb |
| `readme.md` | How to run the two-hop migration |

---

### Task 1: Relative path normalization

**Files:**
- Create: `filesync/__init__.py`
- Create: `filesync/paths.py`
- Test: `tests/test_paths.py`

**Interfaces:**
- Consumes: nothing
- Produces: `normalize_relpath(path: str, root: str | None = None) -> str`

- [ ] **Step 1: Write the failing test**

Create `tests/test_paths.py`:

```python
from filesync.paths import normalize_relpath


def test_backslashes_become_slashes():
    assert normalize_relpath(r"Camera\IMG_001.jpg") == "Camera/IMG_001.jpg"


def test_strips_leading_slash():
    assert normalize_relpath("/sdcard/DCIM/Camera/a.jpg") == "sdcard/DCIM/Camera/a.jpg"


def test_relative_to_android_root():
    assert (
        normalize_relpath("/sdcard/DCIM/Camera/a.jpg", root="/sdcard/DCIM")
        == "Camera/a.jpg"
    )


def test_relative_to_root_with_trailing_slash():
    assert (
        normalize_relpath("/sdcard/DCIM/Camera/a.jpg", root="/sdcard/DCIM/")
        == "Camera/a.jpg"
    )


def test_already_relative_unchanged():
    assert normalize_relpath("Camera/a.jpg") == "Camera/a.jpg"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest tests/test_paths.py -v`

Expected: FAIL with `ModuleNotFoundError: No module named 'filesync'`

- [ ] **Step 3: Write minimal implementation**

Create empty `filesync/__init__.py`.

Create `filesync/paths.py`:

```python
def normalize_relpath(path: str, root: str | None = None) -> str:
    text = (path or "").replace("\\", "/").strip()
    root_text = (root or "").replace("\\", "/").rstrip("/")
    if root_text:
        if text == root_text:
            return ""
        prefix = root_text + "/"
        if text.startswith(prefix):
            text = text[len(prefix):]
    return text.lstrip("/")
```

- [ ] **Step 4: Run test to verify it passes**

Run: `python3 -m pytest tests/test_paths.py -v`

Expected: 5 passed

- [ ] **Step 5: Commit**

```bash
git add filesync/__init__.py filesync/paths.py tests/test_paths.py
git commit -m "$(cat <<'EOF'
Add relative path normalization for local and Android paths.

EOF
)"
```

---

### Task 2: Manifest load, save, and original-time preference

**Files:**
- Create: `filesync/manifest.py`
- Test: `tests/test_manifest.py`

**Interfaces:**
- Consumes: `normalize_relpath` from `filesync.paths`
- Produces:
  - `MANIFEST_NAME = ".filesync-manifest.json"`
  - `@dataclass class FileRecord: size: int; mtime: int; atime: int; birth: int`
  - `@dataclass class Manifest: version: int; source: dict; files: dict[str, FileRecord]`
  - `empty_manifest(source: dict | None = None) -> Manifest`
  - `load_manifest(directory: str) -> Manifest | None`
  - `save_manifest(directory: str, manifest: Manifest) -> None`
  - `upsert_file(manifest: Manifest, relpath: str, record: FileRecord) -> None`
  - `record_for(relpath: str, source_manifest: Manifest | None, captured: FileRecord) -> FileRecord`

`record_for` returns the source-manifest record (same relpath) when present; otherwise `captured`. Size in the returned record must stay `captured.size` so skip/copy uses the live file size.

- [ ] **Step 1: Write the failing test**

Create `tests/test_manifest.py`:

```python
import json
from pathlib import Path

from filesync.manifest import (
    FileRecord,
    empty_manifest,
    load_manifest,
    record_for,
    save_manifest,
    upsert_file,
)


def test_round_trip(tmp_path: Path):
    manifest = empty_manifest({"kind": "mtp", "path": "/sdcard/DCIM", "device": "SERIAL"})
    upsert_file(
        manifest,
        r"Camera\IMG_001.jpg",
        FileRecord(size=10, mtime=1700000123, atime=1700000123, birth=0),
    )
    save_manifest(str(tmp_path), manifest)

    loaded = load_manifest(str(tmp_path))
    assert loaded is not None
    assert loaded.version == 1
    assert loaded.source["kind"] == "mtp"
    assert "Camera/IMG_001.jpg" in loaded.files
    rec = loaded.files["Camera/IMG_001.jpg"]
    assert rec.mtime == 1700000123
    assert rec.birth == 0
    on_disk = json.loads((tmp_path / ".filesync-manifest.json").read_text())
    assert on_disk["files"]["Camera/IMG_001.jpg"]["mtime"] == 1700000123


def test_missing_manifest_returns_none(tmp_path: Path):
    assert load_manifest(str(tmp_path)) is None


def test_record_for_prefers_source_manifest_times():
    source = empty_manifest()
    upsert_file(
        source,
        "Camera/a.jpg",
        FileRecord(size=1, mtime=111, atime=111, birth=0),
    )
    captured = FileRecord(size=999, mtime=222, atime=222, birth=0)
    chosen = record_for("Camera/a.jpg", source, captured)
    assert chosen.mtime == 111
    assert chosen.atime == 111
    assert chosen.size == 999


def test_record_for_uses_captured_when_absent():
    captured = FileRecord(size=5, mtime=333, atime=333, birth=0)
    chosen = record_for("other.jpg", empty_manifest(), captured)
    assert chosen == captured
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest tests/test_manifest.py -v`

Expected: FAIL with `ModuleNotFoundError: No module named 'filesync.manifest'`

- [ ] **Step 3: Write minimal implementation**

Create `filesync/manifest.py`:

```python
from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass, field

from filesync.paths import normalize_relpath

MANIFEST_NAME = ".filesync-manifest.json"


@dataclass
class FileRecord:
    size: int
    mtime: int
    atime: int
    birth: int


@dataclass
class Manifest:
    version: int
    source: dict
    files: dict[str, FileRecord] = field(default_factory=dict)


def empty_manifest(source: dict | None = None) -> Manifest:
    return Manifest(version=1, source=source or {}, files={})


def load_manifest(directory: str) -> Manifest | None:
    path = os.path.join(directory, MANIFEST_NAME)
    if not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8") as handle:
        raw = json.load(handle)
    files = {
        normalize_relpath(key): FileRecord(
            size=int(value["size"]),
            mtime=int(value["mtime"]),
            atime=int(value["atime"]),
            birth=int(value.get("birth", 0)),
        )
        for key, value in raw.get("files", {}).items()
    }
    return Manifest(version=int(raw.get("version", 1)), source=raw.get("source") or {}, files=files)


def save_manifest(directory: str, manifest: Manifest) -> None:
    os.makedirs(directory, exist_ok=True)
    payload = {
        "version": manifest.version,
        "source": manifest.source,
        "files": {key: asdict(record) for key, record in manifest.files.items()},
    }
    path = os.path.join(directory, MANIFEST_NAME)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, indent=2)


def upsert_file(manifest: Manifest, relpath: str, record: FileRecord) -> None:
    manifest.files[normalize_relpath(relpath)] = record


def record_for(relpath: str, source_manifest: Manifest | None, captured: FileRecord) -> FileRecord:
    key = normalize_relpath(relpath)
    if source_manifest and key in source_manifest.files:
        original = source_manifest.files[key]
        return FileRecord(
            size=captured.size,
            mtime=original.mtime,
            atime=original.atime,
            birth=original.birth,
        )
    return captured
```

- [ ] **Step 4: Run test to verify it passes**

Run: `python3 -m pytest tests/test_manifest.py tests/test_paths.py -v`

Expected: all passed

- [ ] **Step 5: Commit**

```bash
git add filesync/manifest.py tests/test_manifest.py
git commit -m "$(cat <<'EOF'
Add timestamp manifest load, save, and original-time preference.

EOF
)"
```

---

### Task 3: ADB path, devices, and permission-tolerant file listing

**Files:**
- Create: `filesync/adb.py`
- Test: `tests/test_adb.py`

**Interfaces:**
- Consumes: `normalize_relpath(path, root)`
- Produces:
  - `DEFAULT_ADB_PATH = r"%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"`
  - `resolve_adb_path(env: dict | None = None, which: callable | None = None, exists: callable | None = None) -> str`
  - `parse_devices(output: str) -> list[tuple[str, str | None]]`  # (serial, model)
  - `list_files_from_find(output: str, root: str) -> list[str]`
  - `run_shell(adb: str, serial: str, args: list[str]) -> subprocess.CompletedProcess` — `check=False`, always return the process
  - `list_remote_files(adb: str, serial: str, root: str) -> list[str]` — runs `find <root> -type f 2>/dev/null`, uses stdout even if exit code is non-zero
  - `push(adb: str, serial: str, local: str, remote: str) -> None`
  - `pull(adb: str, serial: str, remote: str, local: str) -> None`
  - `remote_exists(adb: str, serial: str, remote: str) -> bool`
  - `remote_size(adb: str, serial: str, remote: str) -> int | None`

`resolve_adb_path` order: `env["ADB_PATH"]` if that path exists; else `DEFAULT_ADB_PATH` if it exists; else `shutil.which("adb")`; else raise `FileNotFoundError` whose message contains every path tried.

`parse_devices` skips the `List of devices` header and `unauthorized` / `offline` rows; keeps `device` rows. Model comes from `model:<name>` when present.

- [ ] **Step 1: Write the failing test**

Create `tests/test_adb.py`:

```python
import pytest

from filesync.adb import (
    DEFAULT_ADB_PATH,
    list_files_from_find,
    parse_devices,
    resolve_adb_path,
)


def test_resolve_prefers_env(tmp_path):
    fake = tmp_path / "adb.exe"
    fake.write_text("")
    path = resolve_adb_path(env={"ADB_PATH": str(fake)}, exists=lambda p: p == str(fake), which=lambda _: None)
    assert path == str(fake)


def test_resolve_uses_default_when_present():
    path = resolve_adb_path(
        env={},
        exists=lambda p: p == DEFAULT_ADB_PATH,
        which=lambda _: None,
    )
    assert path == DEFAULT_ADB_PATH


def test_resolve_raises_when_missing():
    with pytest.raises(FileNotFoundError, match="ADB_PATH"):
        resolve_adb_path(env={}, exists=lambda _p: False, which=lambda _: None)


def test_parse_devices_extracts_serial_and_model():
    output = (
        "List of devices attached\n"
        "ABC123 device usb:1 product:foo model:Pixel_7 device:panther\n"
        "DEF456 unauthorized usb:2\n"
        "GHI789 device product:bar\n"
    )
    devices = parse_devices(output)
    assert devices[0] == ("ABC123", "Pixel_7")
    assert devices[1] == ("GHI789", None)


def test_list_files_from_find_strips_root_and_cr():
    output = "/sdcard/DCIM/Camera/a.jpg\r\n/sdcard/DCIM/b.jpg\n"
    files = list_files_from_find(output, root="/sdcard/DCIM")
    assert files == ["Camera/a.jpg", "b.jpg"]
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest tests/test_adb.py -v`

Expected: FAIL with `ModuleNotFoundError: No module named 'filesync.adb'`

- [ ] **Step 3: Write minimal implementation**

Create `filesync/adb.py` with the functions above. `list_remote_files` must call:

```python
run_shell(adb, serial, ["sh", "-c", f"find {root} -type f 2>/dev/null"])
```

and parse stdout with `list_files_from_find` even when `returncode != 0`.

`remote_exists`: `ls` the remote path; true unless stderr/stdout contains `No such file or directory`.

`remote_size`: `stat -c %s -- <remote>`; parse integer or return `None`.

`push` / `pull`: `subprocess.run([adb, "-s", serial, "push"|"pull", src, dst], check=True)`.

Full `filesync/adb.py`:

```python
from __future__ import annotations

import os
import shutil
import subprocess

from filesync.paths import normalize_relpath

DEFAULT_ADB_PATH = r"%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"


def resolve_adb_path(env=None, which=None, exists=None) -> str:
    env = os.environ if env is None else env
    which = shutil.which if which is None else which
    exists = os.path.exists if exists is None else exists
    tried = []
    env_path = env.get("ADB_PATH")
    if env_path:
        tried.append(env_path)
        if exists(env_path):
            return env_path
    tried.append(DEFAULT_ADB_PATH)
    if exists(DEFAULT_ADB_PATH):
        return DEFAULT_ADB_PATH
    on_path = which("adb")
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
    return subprocess.run(
        [adb, "-s", serial, "shell", *args],
        capture_output=True,
        text=True,
        check=False,
    )


def list_remote_files(adb: str, serial: str, root: str) -> list[str]:
    result = run_shell(adb, serial, ["sh", "-c", f"find {root} -type f 2>/dev/null"])
    return list_files_from_find(result.stdout, root)


def push(adb: str, serial: str, local: str, remote: str) -> None:
    subprocess.run([adb, "-s", serial, "push", local, remote], check=True)


def pull(adb: str, serial: str, remote: str, local: str) -> None:
    subprocess.run([adb, "-s", serial, "pull", remote, local], check=True)


def remote_exists(adb: str, serial: str, remote: str) -> bool:
    result = run_shell(adb, serial, ["ls", remote])
    text = (result.stderr or "") + (result.stdout or "")
    return "No such file or directory" not in text


def remote_size(adb: str, serial: str, remote: str) -> int | None:
    result = run_shell(adb, serial, ["stat", "-c", "%s", "--", remote])
    text = (result.stdout or "").strip()
    if text.isdigit():
        return int(text)
    return None
```

- [ ] **Step 4: Run test to verify it passes**

Run: `python3 -m pytest tests/test_adb.py tests/test_paths.py -v`

Expected: all passed

- [ ] **Step 5: Commit**

```bash
git add filesync/adb.py tests/test_adb.py
git commit -m "$(cat <<'EOF'
Add ADB helpers that keep listing files after permission errors.

EOF
)"
```

---

### Task 4: Read and write filesystem times

**Files:**
- Create: `filesync/times.py`
- Test: `tests/test_times.py`

**Interfaces:**
- Consumes: `run_shell` from `filesync.adb`
- Produces:
  - `@dataclass class FileTimes: mtime: int; atime: int; birth: int`
  - `FileTimes.effective_birth() -> int` — `birth` if non-zero else `mtime`
  - `parse_stat_output(output: str) -> FileTimes` — expects `stat -c '%Y %X %W'` (`mtime atime birth`)
  - `read_local_times(path: str) -> FileTimes`
  - `write_local_times(path: str, times: FileTimes) -> None`
  - `read_android_times(adb: str, serial: str, remote: str) -> FileTimes | None`
  - `android_touch_args(times: FileTimes) -> list[str]` — `["touch", "-m", "-d", f"@{times.mtime}", remote]` is built by `write_android_times`; `android_touch_args` returns `["-m", "-d", f"@{mtime}"]` for the first attempt and `["-m", "-t", "YYYYMMDDhhmm.ss"]` via `android_touch_t_format(mtime: int) -> str`
  - `write_android_times(adb: str, serial: str, remote: str, times: FileTimes) -> None` — try `-d @epoch`; if returncode != 0, retry with `-t`

`write_local_times` on `win32`: lazy-import `win32file` and `pywintypes`; `SetFileTime` with LastWriteTime=mtime, CreationTime=`effective_birth()`, LastAccessTime=atime or mtime. Elsewhere: `os.utime(path, (atime or mtime, mtime))`.

`read_local_times` on `win32`: `GetFileTime` converted to unix seconds. Elsewhere: `os.stat` — `st_mtime`, `st_atime`, `getattr(st, "st_birthtime", 0)` as ints.

`read_android_times`: `run_shell(..., ["stat", "-c", "%Y %X %W", "--", remote])` then `parse_stat_output`. Return `None` if parse fails.

- [ ] **Step 1: Write the failing test**

Create `tests/test_times.py`:

```python
from pathlib import Path

import pytest

from filesync.times import (
    FileTimes,
    android_touch_t_format,
    parse_stat_output,
    read_local_times,
    write_local_times,
)


def test_parse_stat_output():
    times = parse_stat_output("1700000123 1700000100 0\n")
    assert times.mtime == 1700000123
    assert times.atime == 1700000100
    assert times.birth == 0
    assert times.effective_birth() == 1700000123


def test_parse_stat_rejects_garbage():
    with pytest.raises(ValueError):
        parse_stat_output("not-a-stat")


def test_write_and_read_local_mtime(tmp_path: Path):
    path = tmp_path / "photo.jpg"
    path.write_bytes(b"abc")
    times = FileTimes(mtime=1700000123, atime=1700000123, birth=0)
    write_local_times(str(path), times)
    read = read_local_times(str(path))
    assert read.mtime == 1700000123


def test_touch_t_format():
    assert android_touch_t_format(1700000123) == "202311142215.23"
```

Note: `1700000123` is `2023-11-14 22:15:23 UTC`. `android_touch_t_format` must format **UTC** with `datetime.utcfromtimestamp` / `datetime.fromtimestamp(..., tz=timezone.utc)` as `YYYYMMDDhhmm.ss`.

If the local mtime assertion fails on a filesystem with 2-second FAT resolution, assert `abs(read.mtime - 1700000123) <= 2`. Prefer `<= 0` on NTFS/ext.

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest tests/test_times.py -v`

Expected: FAIL with `ModuleNotFoundError: No module named 'filesync.times'`

- [ ] **Step 3: Write minimal implementation**

Create `filesync/times.py`:

```python
from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from datetime import datetime, timezone

from filesync.adb import run_shell


@dataclass
class FileTimes:
    mtime: int
    atime: int
    birth: int

    def effective_birth(self) -> int:
        return self.birth if self.birth else self.mtime


def parse_stat_output(output: str) -> FileTimes:
    parts = (output or "").strip().split()
    if len(parts) < 3:
        raise ValueError(f"Unexpected stat output: {output!r}")
    return FileTimes(mtime=int(parts[0]), atime=int(parts[1]), birth=int(parts[2]))


def android_touch_t_format(mtime: int) -> str:
    stamp = datetime.fromtimestamp(mtime, tz=timezone.utc)
    return stamp.strftime("%Y%m%d%H%M.%S")


def read_local_times(path: str) -> FileTimes:
    if sys.platform == "win32":
        import pywintypes
        import win32file

        handle = win32file.CreateFile(
            path,
            win32file.GENERIC_READ,
            win32file.FILE_SHARE_READ | win32file.FILE_SHARE_WRITE,
            None,
            win32file.OPEN_EXISTING,
            0,
            0,
        )
        try:
            ctime, atime, mtime = win32file.GetFileTime(handle)
            return FileTimes(
                mtime=int(mtime.timestamp()),
                atime=int(atime.timestamp()),
                birth=int(ctime.timestamp()),
            )
        finally:
            win32file.CloseHandle(handle)
    stat = os.stat(path)
    birth = int(getattr(stat, "st_birthtime", 0) or 0)
    return FileTimes(mtime=int(stat.st_mtime), atime=int(stat.st_atime), birth=birth)


def write_local_times(path: str, times: FileTimes) -> None:
    atime = times.atime or times.mtime
    if sys.platform == "win32":
        import pywintypes
        import win32file

        stamp_mtime = pywintypes.Time(times.mtime)
        stamp_atime = pywintypes.Time(atime)
        stamp_birth = pywintypes.Time(times.effective_birth())
        handle = win32file.CreateFile(
            path,
            win32file.GENERIC_WRITE,
            0,
            None,
            win32file.OPEN_EXISTING,
            0,
            0,
        )
        try:
            win32file.SetFileTime(
                handle,
                CreationTime=stamp_birth,
                LastAccessTime=stamp_atime,
                LastWriteTime=stamp_mtime,
            )
        finally:
            win32file.CloseHandle(handle)
        return
    os.utime(path, (atime, times.mtime))


def read_android_times(adb: str, serial: str, remote: str) -> FileTimes | None:
    result = run_shell(adb, serial, ["stat", "-c", "%Y %X %W", "--", remote])
    try:
        return parse_stat_output(result.stdout)
    except ValueError:
        return None


def write_android_times(adb: str, serial: str, remote: str, times: FileTimes) -> None:
    first = run_shell(adb, serial, ["touch", "-m", "-d", f"@{times.mtime}", remote])
    if first.returncode == 0:
        return
    run_shell(adb, serial, ["touch", "-m", "-t", android_touch_t_format(times.mtime), remote])
```

- [ ] **Step 4: Run test to verify it passes**

Run: `python3 -m pytest tests/test_times.py -v`

Expected: all passed. If `test_touch_t_format` fails, fix the expected string to the UTC format of `1700000123` (`202311142215.23`).

- [ ] **Step 5: Commit**

```bash
git add filesync/times.py tests/test_times.py
git commit -m "$(cat <<'EOF'
Preserve unix mtime via stat, SetFileTime, and Android touch.

EOF
)"
```

---

### Task 5: Copy engine with skip-if-same-size and manifest updates

**Files:**
- Create: `filesync/copy.py`
- Test: `tests/test_copy.py`

**Interfaces:**
- Consumes: `normalize_relpath`, manifest helpers, `FileTimes`, `read_local_times`, `write_local_times`, `read_android_times`, `write_android_times`, `list_remote_files`, `push`, `pull`, `remote_exists`, `remote_size`
- Produces:
  - `@dataclass class Endpoint: kind: str; path: str; device: str | None = None` — `kind` is `"local"` or `"mtp"`
  - `same_size(dest_size: int | None, source_size: int) -> bool` — True only when `dest_size == source_size`
  - `list_source_files(source: Endpoint, adb: str | None) -> list[str]`
  - `source_size(source: Endpoint, relpath: str, adb: str | None) -> int`
  - `dest_size(dest: Endpoint, relpath: str, adb: str | None) -> int | None` — `None` if missing
  - `capture_record(source: Endpoint, relpath: str, adb: str | None) -> FileRecord`
  - `copy_bytes(source: Endpoint, dest: Endpoint, relpath: str, adb: str | None) -> None`
  - `apply_times(dest: Endpoint, relpath: str, record: FileRecord, adb: str | None) -> None`
  - `sync_directories(source: Endpoint, dest: Endpoint, adb: str | None, logger, checkpoint_path: str | None = None) -> dict` — returns `{"copied": int, "skipped": int, "failed": int}`

`sync_directories` algorithm:

1. If `source.kind == dest.kind == "local"` and `os.path.abspath(source.path) == os.path.abspath(dest.path)`: raise `ValueError("Source and destination are the same")`. If both MTP and `source.device == dest.device` and normalized paths are equal: same error.
2. `relpaths = list_source_files(...)`.
3. `source_manifest = load_manifest(source.path)` if local else `None`. (MTP sources have no local manifest file; times come from `stat`.)
4. `dest_manifest = load_manifest(dest.path)` if dest is local else `empty_manifest({"kind": source.kind, "path": source.path, "device": source.device})`. For MTP dest, keep dest_manifest in memory and also write it to `logs/.filesync-manifest.json` so hop metadata is not lost; **prefer**: when dest is local, write `.filesync-manifest.json` in dest root (spec). When dest is MTP, still write/update a copy under the **source local path** if source is local (`source.path/.filesync-manifest.json` already exists from hop 1 — do not overwrite times). For MTP dest, do not require a remote manifest file.
5. For each relpath (tqdm):
   - `captured = capture_record(...)`
   - `record = record_for(relpath, source_manifest, captured)`
   - if `same_size(dest_size(...), record.size)`: skipped += 1; still `apply_times` so a previous copy with wrong dates gets corrected; `upsert_file` dest_manifest; save dest manifest if dest is local; continue
   - else `copy_bytes`; on failure: logger.exception, failed += 1, delete local partial if dest is local and file exists, continue
   - `apply_times`; `upsert_file`; `save_manifest` if dest local; append relpath to checkpoint file if `checkpoint_path` set; copied += 1

`list_source_files` local: `os.walk`, skip `MANIFEST_NAME`, relative via `normalize_relpath`. MTP: `list_remote_files`.

`copy_bytes` local→local: `os.makedirs(dirname, exist_ok=True)`; `shutil.copy2(src, dst)`.
local→mtp: `push` to `posixpath.join(dest.path, relpath)` with `/` separators.
mtp→local: `os.makedirs`; `pull`.
mtp→mtp: `pull` to tempfile, `push`, delete tempfile.

`capture_record`: size from `os.path.getsize` or `remote_size`; times from `read_local_times` or `read_android_times` (if None, use mtime 0).

Join local dest as `os.path.join(dest.path, *relpath.split("/"))`. Join remote as `dest.path.rstrip("/") + "/" + relpath`.

- [ ] **Step 1: Write the failing test**

Create `tests/test_copy.py`:

```python
from pathlib import Path

import pytest

from filesync.copy import Endpoint, same_size, sync_directories
from filesync.manifest import load_manifest
from filesync.times import FileTimes, read_local_times, write_local_times


def test_same_size_only_when_equal():
    assert same_size(10, 10) is True
    assert same_size(None, 10) is False
    assert same_size(9, 10) is False


def test_rejects_identical_local_paths(tmp_path: Path):
    endpoint = Endpoint(kind="local", path=str(tmp_path))
    with pytest.raises(ValueError, match="same"):
        sync_directories(endpoint, endpoint, adb=None, logger=None)


def test_local_sync_writes_manifest_and_mtime(tmp_path: Path):
    src = tmp_path / "a"
    dst = tmp_path / "b"
    src.mkdir()
    dst.mkdir()
    photo = src / "Camera" / "pic.jpg"
    photo.parent.mkdir()
    photo.write_bytes(b"hello")
    write_local_times(str(photo), FileTimes(mtime=1700000123, atime=1700000123, birth=0))

    result = sync_directories(
        Endpoint(kind="local", path=str(src)),
        Endpoint(kind="local", path=str(dst)),
        adb=None,
        logger=None,
    )
    copied = dst / "Camera" / "pic.jpg"
    assert copied.read_bytes() == b"hello"
    assert result["copied"] == 1
    assert abs(read_local_times(str(copied)).mtime - 1700000123) <= 2
    manifest = load_manifest(str(dst))
    assert manifest is not None
    assert manifest.files["Camera/pic.jpg"].mtime == 1700000123


def test_second_run_skips_same_size(tmp_path: Path):
    src = tmp_path / "a"
    dst = tmp_path / "b"
    src.mkdir()
    dst.mkdir()
    (src / "f.bin").write_bytes(b"xyz")
    sync_directories(Endpoint("local", str(src)), Endpoint("local", str(dst)), None, None)
    result = sync_directories(Endpoint("local", str(src)), Endpoint("local", str(dst)), None, None)
    assert result["skipped"] == 1
    assert result["copied"] == 0


def test_failed_copy_does_not_enter_manifest(tmp_path: Path, monkeypatch):
    import filesync.copy as copy_mod

    src = tmp_path / "a"
    dst = tmp_path / "b"
    src.mkdir()
    dst.mkdir()
    (src / "f.bin").write_bytes(b"xyz")

    def boom(*_args, **_kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(copy_mod.shutil, "copy2", boom)
    result = sync_directories(Endpoint("local", str(src)), Endpoint("local", str(dst)), None, None)
    assert result["failed"] == 1
    assert load_manifest(str(dst)) is None or "f.bin" not in (load_manifest(str(dst)).files if load_manifest(str(dst)) else {})
    assert not (dst / "f.bin").exists()
```

`logger=None` must be treated as a logger that uses `logging.getLogger("filesync")`.

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest tests/test_copy.py -v`

Expected: FAIL with `ModuleNotFoundError: No module named 'filesync.copy'`

- [ ] **Step 3: Write minimal implementation**

Create `filesync/copy.py` implementing the interfaces above. Use `tqdm` around the file loop. Import `shutil` at module level as `shutil` so the monkeypatch in the test works (`filesync.copy.shutil.copy2`).

On copy failure for local dest: `if os.path.exists(dest_file): os.remove(dest_file)`.

Do not call `adb root`. Do not `chmod`.

Include this helper:

```python
def same_size(dest_size: int | None, source_size: int) -> bool:
    return dest_size is not None and dest_size == source_size
```

`sync_directories` must save the dest manifest after every successful copy or skip when dest.kind == "local".

- [ ] **Step 4: Run test to verify it passes**

Run: `python3 -m pytest tests/test_copy.py tests/test_manifest.py tests/test_times.py -v`

Expected: all passed

- [ ] **Step 5: Commit**

```bash
git add filesync/copy.py tests/test_copy.py
git commit -m "$(cat <<'EOF'
Sync files with skip-if-same-size and per-file manifest updates.

EOF
)"
```

---

### Task 6: CLI in FileSync.py

**Files:**
- Modify: `FileSync.py` (replace contents)
- Test: `tests/test_cli.py`

**Interfaces:**
- Consumes: `Endpoint`, `sync_directories`, `resolve_adb_path`, `parse_devices`, `run_shell` (for directory listing UX)
- Produces:
  - `select_device(devices: list[tuple[str, str | None]], choose: callable) -> str` — auto-return serial if len==1; else print numbered list and call `choose("Select a device: ")` until valid
  - `parse_kind(text: str) -> str` — `"mtp"` or `"local"`; raise `ValueError` otherwise
  - `run_once(source: Endpoint, dest: Endpoint, adb: str | None) -> dict` — wraps `sync_directories` with `logs/checkpoint.txt`

Replace `FileSync.py` so it is CLI-only: logging to `logs/main_logger.log`, Tkinter for local folders, stdin for mtp/local and confirm (`confirm`/`c`). When a side is MTP, resolve ADB (abort with printed FileNotFoundError if missing), `adb devices -l`, `select_device`. **Selecting dest MTP must prompt for a device even if source was local** (this is the NameError bug). Traverse phone dirs: print `ls` of current path (default `/sdcard/`), accept directory name, `..`, or `select`. After sync, ask to start again.

Do not import `win32file` in `FileSync.py`. Do not hardcode the old `platform-tools-latest-windows` path.

- [ ] **Step 1: Write the failing test**

Create `tests/test_cli.py`:

```python
import pytest

from FileSync import parse_kind, select_device


def test_parse_kind():
    assert parse_kind("MTP") == "mtp"
    assert parse_kind(" local ") == "local"
    with pytest.raises(ValueError):
        parse_kind("usb")


def test_select_device_auto_when_one():
    assert select_device([("SERIAL1", "Pixel")], choose=lambda _: "99") == "SERIAL1"


def test_select_device_uses_number():
    answers = iter(["3", "2"])
    serial = select_device(
        [("AAA", None), ("BBB", "Pixel_7")],
        choose=lambda _prompt: next(answers),
    )
    assert serial == "BBB"
```

Running pytest on `FileSync.py` requires the repo root on `sys.path` (pytest default). If `import FileSync` fails because the filename is the same as the package conceptually, it still works: module name `FileSync`.

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest tests/test_cli.py -v`

Expected: FAIL (`parse_kind` not defined in current `FileSync.py`)

- [ ] **Step 3: Write minimal implementation**

Replace `FileSync.py` with CLI that defines `parse_kind`, `select_device`, `run_once`, and `main`. Keep `traverse_mtp_directories(adb, serial)` using `run_shell(adb, serial, ["ls", current_path])`.

`run_once`:

```python
def run_once(source, dest, adb):
    os.makedirs("logs", exist_ok=True)
    logger = logging.getLogger("main")
    return sync_directories(
        source,
        dest,
        adb=adb,
        logger=logger,
        checkpoint_path=os.path.join("logs", "checkpoint.txt"),
    )
```

`main` loop:

1. `source_kind = parse_kind(input("Type 'mtp' or 'local' for source: "))`
2. If mtp: `adb = resolve_adb_path()`; list devices via `subprocess.check_output([adb, "devices", "-l"]).decode()`; `parse_devices`; `select_device`; `path = traverse_mtp_directories(adb, serial)`; `source = Endpoint("mtp", path, serial)`
3. Else: Tkinter `askdirectory`; `source = Endpoint("local", path)`
4. Repeat independently for dest (new device prompt if mtp)
5. If not source.path or not dest.path: print invalid; continue
6. Confirm `confirm`/`c`
7. If any side is mtp and `adb` unset, `adb = resolve_adb_path()`
8. `run_once(source, dest, adb)`
9. Ask start again

Need `adb` variable initialized to `None` at the start of each loop iteration.

- [ ] **Step 4: Run test to verify it passes**

Run: `python3 -m pytest tests -v`

Expected: all passed (paths, manifest, adb, times, copy, cli)

- [ ] **Step 5: Commit**

```bash
git add FileSync.py tests/test_cli.py
git commit -m "$(cat <<'EOF'
Replace FileSync CLI so source and dest each pick local or MTP.

EOF
)"
```

---

### Task 7: Requirements and readme

**Files:**
- Modify: `requirements.txt`
- Modify: `readme.md`

**Interfaces:**
- Consumes: the CLI usage from Task 6
- Produces: install + two-hop run instructions

- [ ] **Step 1: Write requirements.txt**

```text
tqdm==4.66.4
pywin32==306
pytest==8.3.2
```

Remove `pyadb`.

- [ ] **Step 2: Rewrite readme.md** to cover:

  - Purpose: one-way copy with original mtimes via `.filesync-manifest.json`
  - Install: Windows Python 3.10+, `pip install -r requirements.txt`, USB debugging, ADB at the SDK path or `ADB_PATH`
  - Hop 1: `py -3 FileSync.py` → source mtp (old phone) → dest local (backup folder)
  - Hop 2: same backup folder as source local → dest mtp (new phone)
  - Manifest is written on the PC dest; hop 2 reuses those times
  - This does not copy apps/SMS/accounts
  - Prototype scripts are unused

- [ ] **Step 3: Run the full test suite**

Run: `python3 -m pytest tests -v`

Expected: all passed

- [ ] **Step 4: Commit**

```bash
git add requirements.txt readme.md
git commit -m "$(cat <<'EOF'
Document two-hop phone migration and drop unused pyadb.

EOF
)"
```

---

## Spec coverage

| Spec requirement | Task |
|---|---|
| A→B→C two runs, any local/MTP combo | 5, 6 |
| `.filesync-manifest.json` with original epoch times | 2, 5 |
| Prefer source manifest times on later hops | 2, 5 |
| `stat` not `ls -l` | 4 |
| Windows SetFileTime ctime=birth or mtime | 4 |
| Android `touch -d @epoch` then `-t` | 4 |
| ADB path env / SDK / PATH | 3 |
| Independent source/dest device selection | 6 |
| `find` permission errors do not abort | 3 |
| Skip same size; resume | 5 |
| Per-file failure log/continue; delete partial | 5 |
| Reject source==dest | 5 |
| No adb root / chmod 777 | 3, 5, 6 |
| Tests without a phone | 1–6 |
| `py -3 FileSync.py` | 6, 7 |
| Prototypes left alone | 7 (readme only) |
| MediaStore gallery dates | non-goal, omitted |
| Media scanner broadcast | omitted this pass (spec: optional/best-effort; YAGNI until live hop 2) |

## Placeholder / consistency review

- Function names are stable across tasks: `normalize_relpath`, `FileRecord`, `record_for`, `FileTimes`, `resolve_adb_path`, `list_remote_files`, `Endpoint`, `sync_directories`, `parse_kind`, `select_device`.
- Manifest keys always pass through `normalize_relpath`.
- `1700000123` UTC format for `touch -t` is `202311142215.23`.
