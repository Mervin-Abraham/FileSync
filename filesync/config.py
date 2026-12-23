"""FileSync's default settings. This file is committed and always present.

To change something on one machine, put the same name in ``localsettings.py`` (gitignored,
next to ``FileSync.py``): whatever it sets wins over this file. Keep machine-specific values
(file paths such as ``ADB_PATH``, ``STATE_FILE``, ``LOG_DIR`` and ``WSL_ADB_GLOB``) out of this file and in
``localsettings.py``; see ``filesync/settings.py`` for how the two are combined.

Read settings as ``settings.NAME`` (from ``filesync import settings``), not from this module,
so that a ``localsettings.py`` override is seen.
"""

# --- copy speed -------------------------------------------------------------
# "auto" tunes the number of files copied at once; a number (1, 2, 3, ...) fixes it.
# 1 copies strictly one file at a time. Big files always go one at a time on "auto".
COPY_JOBS = "auto"
MIN_COPY_JOBS = 2  # lowest worker count "auto" will drop to
DEFAULT_COPY_JOBS = 4  # starting point when a number of workers is needed
MAX_COPY_JOBS = 8  # highest worker count, for "auto" and for a fixed number
# Above this average file size, extra workers barely help and "auto" skips its test run.
PROBE_MAX_AVG_BYTES = 64 * 1024 * 1024
# How "auto" finds the best worker count: it times short runs with each of these counts
# on separate batches of files, but only when there are at least MIN_FILES_TO_PROBE files.
PROBE_CANDIDATES = (2, 4, 6, 8)
PROBE_FILES_PER_CANDIDATE = 8
MIN_FILES_TO_PROBE = 16
# While copying, "auto" re-checks speed every ADJUST_EVERY finished files: it adds a worker
# if speed rose by more than IMPROVE_RATIO, and drops one if it fell below DEGRADE_RATIO.
ADJUST_EVERY = 50
IMPROVE_RATIO = 1.08
DEGRADE_RATIO = 0.92

# --- free space -------------------------------------------------------------
# Never start a copy that would leave less than this fraction of the destination free.
FREE_SPACE_RESERVE = 0.01

# --- phone ------------------------------------------------------------------
PHONE_ROOT = "/sdcard/"  # where phone folder browsing starts, and the top it cannot leave
ADB_DEVICES_TIMEOUT = 15  # seconds to wait for "adb devices" before giving up
# Shown when adb cannot be found. Google's official platform-tools page and direct download;
# {os} becomes windows, linux or darwin (macOS).
ADB_DOWNLOAD_PAGE = "https://developer.android.com/tools/releases/platform-tools"
ADB_DOWNLOAD_ZIP = "https://dl.google.com/android/repository/platform-tools-latest-{os}.zip"

# --- resume and saving ------------------------------------------------------
# A half-copied file continues from a whole multiple of this many bytes below what is
# on disk, so a last write cut short by a pause or a cable pull is never trusted.
RESUME_ALIGN_BYTES = 1024 * 1024
MANIFEST_SAVE_EVERY = 25  # the date manifest is written to disk after this many files
FILE_REPLACE_ATTEMPTS = 8  # tries to rename a finished file when Windows has it locked

# --- files FileSync writes ------------------------------------------------------
# Only the file names are here. WHERE they go (STATE_FILE, LOG_DIR) is machine-specific and
# is set in localsettings.py; by default they are next to FileSync.py.
STATE_FILENAME = ".filesync-state.json"  # remembered folders and the last unfinished copy
LOG_FILENAME = "main_logger.log"

# --- lists and polling --------------------------------------------------------
MAX_NAME_CHARS = 100  # longer file names are shortened in the middle
FILE_LIST_LIMIT = 15  # files shown per folder while browsing
SKIP_FILE_LIMIT = 30  # files numbered on the skip screen
PROGRESS_POLL_SECONDS = 1.0  # how often a running transfer's size is read
PHONE_POLL_SECONDS = 2.0  # how often to look for the phone while waiting to resume
KEY_POLL_SECONDS = 0.2  # how often the keyboard is checked for the pause key

# --- progress screen --------------------------------------------------------
LAST_TRANSFERS_SHOWN = 5  # finished files listed under "Last 5 transfers"
SPEED_WINDOW_FILES = 5  # the live speed is averaged over this many finished files
DASHBOARD_REFRESH_PER_SECOND = 8
SPARKLINE_WIDTH = 20  # width of the speed and file bars, in characters
SPARKLINE_HISTORY = 120  # speed samples kept for the speed bar
# Characters for the bars. Use plain ones like "._-=#" if your terminal shows boxes.
SPARK_CHARS = "▁▂▃▄▅▆▇█"
BAR_DONE_CHAR = "█"
BAR_ACTIVE_CHAR = "▓"
BAR_EMPTY_CHAR = "░"
