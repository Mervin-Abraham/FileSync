"""
Local settings TEMPLATE: this machine's overrides for FileSync.

    cp localsettings.example.py localsettings.py

``localsettings.py`` is GITIGNORED. Every setting has a default in ``filesync/config.py``
(committed, always there); anything you set here wins over it. Put machine-specific values
here, above all file paths. Uncomment only the lines you want.

An unknown setting name or a wrong kind of value stops FileSync with a message, so typos do
not go unnoticed. FileSync also writes ``ADB_PATH`` into this file by itself the first time
it has to ask where adb is.
"""

# --- machine-specific: file paths (no default in config.py) -----------------------
# Full path to adb, or to its platform-tools folder. Leave out to look in the usual places.
# ADB_PATH = r"C:\platform-tools\adb.exe"
# ADB_PATH = "/usr/bin/adb"
# Where the remembered folders and the last unfinished copy are kept. Empty = next to FileSync.py.
# STATE_FILE = ""
# Where the logs go. Empty = a "logs" folder next to FileSync.py. Relative paths are relative to FileSync.py.
# LOG_DIR = ""

# Where to look for a Windows adb.exe when running inside WSL (* matches any folder name).
# WSL_ADB_GLOB = "/mnt/c/Users/*/AppData/Local/Android/Sdk/platform-tools/adb.exe"

# --- anything else from filesync/config.py can be overridden the same way -----------
# COPY_JOBS = 1             # copy strictly one file at a time
# FREE_SPACE_RESERVE = 0.05 # keep 5% of the destination free
# MAX_NAME_CHARS = 80
# BAR_DONE_CHAR = "#"       # plain characters if your terminal shows boxes
