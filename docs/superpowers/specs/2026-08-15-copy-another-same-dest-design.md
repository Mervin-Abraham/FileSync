# Copy another folder, same dest, keep folder names

Date: 2026-08-15  
Status: approved

## Goal

After a copy finishes, the user can copy another **folder** without quitting. The previous destination is offered for reuse **until FileSync exits**. Each added source folder lands under its own name on the dest so folders do not mix. Parent directories are created on PC and phone.

## After-copy menu

Replace `1) Run again` / `2) Quit` with:

1. Copy another folder to the same dest  
2. New destination  
3. Quit  

Option 1 keeps dest (kind, path, device) and only prompts for a new source folder, then recap → start.  
Option 2 prompts source and dest from scratch (no “same as last” shortcut).  
Last dest is session-only (not written to disk).

If dest has already been chosen this session and the user is on the first dest prompt of a **new destination** flow, do not auto-fill; they asked for a new dest.

## Folder structure (wrap)

Dest-relative path is `<source-folder-name>/<paths inside that folder>`.

Examples, dest = `D:\Personal\Phone Backup`:

| Source | Dest files |
|---|---|
| `/sdcard/Pictures/Picsart/` | `D:\Personal\Phone Backup\Picsart\…` |
| `/sdcard/DCIM/` | `D:\Personal\Phone Backup\DCIM\Camera\…` |
| `/sdcard/` (phone root) | `D:\Personal\Phone Backup\DCIM\…` (no extra `sdcard` folder) |
| PC backup folder that already has `.filesync-manifest.json` | contents as stored (no extra backup-folder name) so hop 2 is `/sdcard/DCIM/…` |

Wrap prefix is empty when:

- source is MTP and the selected path is phone storage root (`/sdcard` / `/sdcard/`), or  
- source is local and that folder already contains `.filesync-manifest.json` (hop 2).

Otherwise prefix = last path component (`Picsart`, `DCIM`).

Engine: `sync_directories(..., dest_prefix: str = "")`. Empty prefix preserves today’s layout (tests and hop 2). CLI computes prefix via `dest_prefix_for(source)` and passes it. Recap shows dest including the wrap folder when prefix is non-empty.

Manifest keys at the dest root include the prefix (`Picsart/foo.jpg`) so a later hop 2 from that dest root still has original times.

## Create folders

Local dest: keep `os.makedirs(..., exist_ok=True)` for parent dirs.  
MTP dest: `mkdir -p` the remote parent of each file before `adb push` (nested `DCIM/Camera/` must exist).

## Non-goals

- Picking a single file (folders only)  
- Remembering dest after quit  
- Flattening files into dest with no subfolders  

## Tests

- `dest_prefix_for`: Picsart → `Picsart`; `/sdcard/` → `""`; local dir with manifest → `""`  
- `sync_directories` with `dest_prefix="DCIM"` writes `dest/DCIM/Camera/pic.jpg` and manifest key `DCIM/Camera/pic.jpg`  
- Default `dest_prefix=""` still writes `dest/Camera/pic.jpg`  
- MTP copy calls `mkdir -p` on the remote parent  
- After-copy menu: `1` same dest, `2` new dest, `3` quit  
- Phone folder walk unchanged  
