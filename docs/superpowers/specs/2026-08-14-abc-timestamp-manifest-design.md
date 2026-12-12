# A→B→C file transfer with timestamp manifest

Date: 2026-08-14  
Status: draft for review

## Goal

Copy any files from a source (A) to a destination (B), then from B to another destination (C), so that C has the same relative paths, the same bytes, and the same filesystem times as A — not “copied today.”

Typical run is **two launches** of the same script (one phone at a time):

1. A→B: old phone (MTP) → folder on this PC (local). Writes files + `.filesync-manifest.json`.
2. Unplug A, plug C.
3. B→C: that same PC folder (local) → new phone (MTP). Reads the manifest and stamps C with A’s times.

A, B, and C can each be local or MTP. Two phones connected at once is supported (two serials) but not required.

## Non-goals (this pass)

- Apps, SMS, accounts, call logs, or other non-file phone state
- Patching Android MediaStore “date added” so Gallery shows original dates (filesystem mtime + EXIF only)
- MTP-as-drive-letter / Windows portable-device APIs
- Reworking the two prototype scripts (`FileSyncLocalToMTP.py`, `FileSyncMTPToLocal.py`); `FileSync.py` is the only entry point
- Running the real copy from WSL (`pywin32` needs Windows Python)

## Success criteria

After A→B→C:

1. Every copied file on C matches A’s relative path and size.
2. Each file’s mtime on C equals A’s mtime (unix epoch seconds).
3. On Windows (B), Explorer “Date modified” matches A’s mtime; “Date created” is set to A’s mtime when Android birth time is missing (usual case).
4. Interrupted runs can resume: existing dest files with the same size are skipped; remaining files continue.
5. Permission-denied dirs on the phone (e.g. `Android/data`) are logged and skipped; they do not abort the job.

## Architecture

One CLI: `FileSync.py`, run with Windows Python.

```
FileSync.py          CLI: pick source/dest, confirm, run, optional second hop
filesync/adb.py      ADB path, devices, shell, list/push/pull
filesync/times.py    Read/write mtime (and Windows ctime) on local and Android
filesync/manifest.py Load/save/merge `.filesync-manifest.json`
filesync/copy.py     Walk source, copy bytes, stamp times, update manifest
```

`logs/` stays as today: main log + checkpoint of processed relative paths.

## Manifest

Written at the **destination root**: `.filesync-manifest.json`.

```json
{
  "version": 1,
  "source": {"kind": "mtp", "path": "/sdcard/DCIM", "device": "SERIAL"},
  "files": {
    "Camera/IMG_001.jpg": {
      "size": 1234567,
      "mtime": 1700000123,
      "atime": 1700000123,
      "birth": 0
    }
  }
}
```

Rules:

- Relative paths are the keys; always `/`-separated, no leading slash.
- Times are unix epoch seconds from the **original** source (A).
- If the source directory already has a manifest (B after A→B), later hops **reuse those times**. Do not re-capture from B’s filesystem.
- If there is no manifest, capture times from the live source (`stat` on Android, `GetFileTime` / `os.stat` on Windows).
- After each successful file copy, append/update that file in the dest manifest (so a crash still keeps times for files already done).

## Timestamp handling

**Read (Android):** `stat -c '%Y %X %W'` per file (mtime, atime, birth). Birth is often `0`; then treat birth as mtime for Windows ctime. Never use `ls -l`.

**Read (Windows):** `GetFileTime` via pywin32.

**Write (Windows):** `SetFileTime` — LastWriteTime = mtime, CreationTime = birth or mtime, LastAccessTime = atime or mtime.

**Write (Android):** `touch -m -d @<mtime>` (toybox). If that fails, fall back to `touch -m -t YYYYMMDDhhmm.ss`. Then `adb shell am broadcast` media scanner on the dest folder is optional and best-effort only.

`adb push` / `adb pull` are byte copies only. Times are always applied **after** the copy from the manifest, never trusted from the transfer tool.

## Copy behavior

1. Resolve ADB: env `ADB_PATH`, else `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`, else `adb` on PATH. Fail with a clear message if missing.
2. User picks source kind (local | mtp) and dest kind independently. MTP prompts for a device if more than one is connected. Local uses Tkinter folder dialog.
3. Confirm, then:
   - List source files (local `os.walk` or `adb shell find … -type f`). `find` must ignore permission errors (`2>/dev/null` or non-zero exit with stdout still used).
   - Paths stored relative to the chosen root.
   - Load dest manifest if present; load source manifest if present (preferred times).
   - For each relative path: skip if dest exists and size matches; else copy; stamp times; record in dest manifest and checkpoint.
4. Local→local uses `shutil.copy2` then `SetFileTime` from the manifest (copy2 alone is not enough for Windows ctime).
5. Do not `adb root` or `chmod 777`.

## Error handling

- Per-file failures: log, continue, do not write that file into the dest manifest.
- Partial dest file: delete it, do not checkpoint it.
- No device / bad ADB path: stop before listing.
- Source == dest: reject.

## Testing (without a phone)

- Manifest round-trip (write, read, path normalization).
- Relative-path comparison (no more absolute MTP vs relative local mismatch).
- Skip-if-same-size logic.
- Time apply helpers with a local temp dir (Windows ctime/mtime).
- ADB helpers mocked (no live device required for CI).

Live A→B→C against a phone is a manual check after the unit tests pass.

## How you run it (intended)

```text
py -3 FileSync.py
```

From `<project folder>` (Windows Python 3.10 + `pywin32`). USB debugging on, old phone for hop 1, new phone for hop 2.
