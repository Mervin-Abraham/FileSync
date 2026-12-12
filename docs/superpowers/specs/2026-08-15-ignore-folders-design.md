# Ignore selected folders

Date: 2026-08-15  
Status: approved

## Goal

After picking a source folder, the user can skip one or more subfolders (and everything inside them) for that copy.

## Flow

After source is chosen, before destination:

1. Ignore some folders  
2. Copy everything  
`b` Back to source pick  

Option 2: ignore list is empty.  
Option 1: walk folders under the source (one level at a time):

- `1` / `2` / … — open that subfolder  
- `i1` / `i2` — toggle ignore on that subfolder (all files under it)  
- `i` — toggle ignore on the folder you are in (not allowed at the source root)  
- `0` — Done  
- `b` — Up; at source root, back to Ignore vs Copy everything  

Ignored folders show `[x]`. Ignoring a parent ignores children. Un-ignoring only works on a folder you toggled, not on a child of an ignored parent.

Recap lists ignored folder names. Summary includes `Ignored N` (files not copied because of this list).

Copying another folder to the same dest asks again for the new source.

## Engine

`sync_directories(..., ignore_prefixes: list[str] = ())`  
A source-relative file `relpath` is ignored if it equals a prefix or starts with `prefix + "/"`.  
Ignore applies to source paths **before** dest wrap (`Picsart/…`). Default empty list keeps existing tests.

## Non-goals

- Persist ignore lists across quit  
- Ignore individual files  
- Exceptions under an ignored parent  
