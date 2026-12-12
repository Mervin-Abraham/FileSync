# Numbered FileSync CLI (pass A)

Date: 2026-08-15  
Status: approved

## Goal

Replace magic-word prompts (`mtp`, `select`, `confirm`) with numbered menus. Fix phone folder listing so `ls` shows the folder you are actually in, not Android `/`.

Pass B (rich/colors) is out of scope.

## Listing bug

`adb shell sh -c ls '/sdcard/'` is concatenated by ADB into `sh -c ls '/sdcard/'`. `-c` only runs `ls`, whose cwd is `/`, so every folder looks like `proc`, `system`, `vendor`, `product`. Choosing `product` then appends that name onto `/sdcard/…`.

Fix: `run_shell` must pass **one** remote command string after `adb shell`.

Phone paths use `posixpath`, never Windows `os.path`.

## Menus

- Kind: `1) Phone (ADB)` `2) This PC` (`mtp`/`local` still accepted)
- Phone folders: numbered dirs, `0) Use this folder`, `b) Up one level`; `/…` typed path still works
- PC folder: `1) Browse…` `2) Type a path`
- Recap, then `1) Start copy` `2) Cancel`
- After run: `1) Run again` `2) Quit`
- Ctrl+C prints `Cancelled.` and exits without a traceback
