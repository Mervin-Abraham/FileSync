"""localsettings.py: defaults, overrides, validation, and saving."""

import os

import pytest

from filesync import settings
from filesync.settings import SettingsError, load_local_settings, save_setting


def _fresh():
    """A copy of the defaults to load a settings file into, without touching the real module."""
    target = dict(settings._DEFAULTS)
    return target


def test_defaults_resolve_next_to_the_program_not_the_current_folder(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    target = _fresh()
    assert load_local_settings(str(tmp_path / "missing.py"), target) == []
    assert target["STATE_FILE"] == os.path.join(settings.PROJECT_DIR, ".filesync-state.json")
    assert target["LOG_DIR"] == os.path.join(settings.PROJECT_DIR, "logs")
    assert os.path.isabs(target["STATE_FILE"]) and os.path.isabs(target["LOG_DIR"])


def test_localsettings_overrides_defaults(tmp_path):
    f = tmp_path / "localsettings.py"
    f.write_text(
        "import os\n"
        "# comments and helper code are fine\n"
        f"_base = {str(tmp_path / 'data')!r}\n"
        "ADB_PATH = r'C:\\\\platform-tools\\\\adb.exe'\n"
        "COPY_JOBS = 1\n"
        "FREE_SPACE_RESERVE = 0.05\n"
        "MAX_NAME_CHARS = 80\n"
        "LOG_DIR = _base + '/filesync-logs'\n"
        "STATE_FILE = 'state/mine.json'\n",
        encoding="utf-8",
    )
    target = _fresh()
    applied = load_local_settings(str(f), target)
    assert set(applied) == {"ADB_PATH", "COPY_JOBS", "FREE_SPACE_RESERVE", "MAX_NAME_CHARS", "LOG_DIR", "STATE_FILE"}
    assert target["COPY_JOBS"] == 1 and target["FREE_SPACE_RESERVE"] == 0.05 and target["MAX_NAME_CHARS"] == 80
    assert target["LOG_DIR"] == os.path.normpath(str(tmp_path / "data") + "/filesync-logs")  # an absolute path is kept
    assert target["STATE_FILE"] == os.path.join(settings.PROJECT_DIR, "state", "mine.json")  # relative to FileSync.py
    assert target["ADB_PATH"].endswith("adb.exe")


def test_a_misspelled_setting_stops_with_a_helpful_message(tmp_path):
    f = tmp_path / "localsettings.py"
    f.write_text("ADB_PTH = '/usr/bin/adb'\n", encoding="utf-8")
    with pytest.raises(SettingsError, match=r"unknown setting ADB_PTH.*ADB_PATH"):
        load_local_settings(str(f), _fresh())


@pytest.mark.parametrize(
    "line",
    [
        "MAX_COPY_JOBS = 'eight'",  # wrong kind
        "FREE_SPACE_RESERVE = 'a bit'",
        "ADB_PATH = 5",
        "MAX_NAME_CHARS = True",  # a bool is not a number here
        "FREE_SPACE_RESERVE = 1",  # would block every copy
        "FREE_SPACE_RESERVE = -0.1",
        "MAX_COPY_JOBS = 0",  # must be positive
        "PROGRESS_POLL_SECONDS = 0",  # would spin the CPU
        "IMPROVE_RATIO = 0.9",  # must be above 1
        "DEGRADE_RATIO = 1.2",  # must be below 1
        "PROBE_CANDIDATES = ()",
        "PROBE_CANDIDATES = (2, 'x')",
        "PROBE_CANDIDATES = (2, 0)",
        "BAR_DONE_CHAR = '##'",  # exactly one character
        "SPARK_CHARS = ''",
        "PHONE_ROOT = '  '",
    ],
)
def test_wrong_or_senseless_values_are_rejected(tmp_path, line):
    f = tmp_path / "localsettings.py"
    f.write_text(line + "\n", encoding="utf-8")
    with pytest.raises(SettingsError, match="wrong kind of value"):
        load_local_settings(str(f), _fresh())


def test_sensible_values_are_accepted(tmp_path):
    f = tmp_path / "localsettings.py"
    f.write_text(
        'COPY_JOBS = "auto"\nFREE_SPACE_RESERVE = 0\nFREE_SPACE_RESERVE = 0.1\n'
        "PROBE_CANDIDATES = [1, 3]\nIMPROVE_RATIO = 1.5\nDEGRADE_RATIO = 0.5\nBAR_DONE_CHAR = '#'\n",
        encoding="utf-8",
    )
    target = _fresh()
    load_local_settings(str(f), target)
    assert target["PROBE_CANDIDATES"] == (1, 3)  # a list is stored as a tuple, like the default
    assert target["FREE_SPACE_RESERVE"] == 0.1


def test_every_default_passes_its_own_validation():
    for name, value in settings._DEFAULTS.items():
        assert settings._value_ok(name, value) or value == "", name


def test_modules_read_settings_when_they_run_not_when_they_load(monkeypatch):
    from filesync import tuner

    monkeypatch.setattr(settings, "PROBE_MAX_AVG_BYTES", 10)
    assert not tuner.should_probe(settings.MIN_FILES_TO_PROBE, settings.MIN_FILES_TO_PROBE * 11)
    monkeypatch.setattr(settings, "PROBE_MAX_AVG_BYTES", 10**9)
    assert tuner.should_probe(settings.MIN_FILES_TO_PROBE, settings.MIN_FILES_TO_PROBE * 11)


def test_a_broken_file_names_the_file_and_the_problem(tmp_path):
    f = tmp_path / "localsettings.py"
    f.write_text("ADB_PATH = \n", encoding="utf-8")
    with pytest.raises(SettingsError, match=r"localsettings\.py could not be read: SyntaxError"):
        load_local_settings(str(f), _fresh())
    f.write_text("raise RuntimeError('boom')\n", encoding="utf-8")
    with pytest.raises(SettingsError, match="boom"):
        load_local_settings(str(f), _fresh())


def test_save_setting_creates_updates_and_keeps_other_lines(tmp_path):
    f = tmp_path / "localsettings.py"
    save_setting("ADB_PATH", "/usr/bin/adb", str(f))
    assert f.read_text(encoding="utf-8").splitlines()[-1] == "ADB_PATH = '/usr/bin/adb'"
    f.write_text(f.read_text(encoding="utf-8") + "COPY_JOBS = 1  # keep me\n", encoding="utf-8")
    save_setting("ADB_PATH", r"C:\my tools\adb.exe", str(f))  # spaces and backslashes survive a round trip
    text = f.read_text(encoding="utf-8")
    assert text.count("ADB_PATH") == 1 and "COPY_JOBS = 1  # keep me" in text
    target = _fresh()
    load_local_settings(str(f), target)
    assert target["ADB_PATH"] == r"C:\my tools\adb.exe" and target["COPY_JOBS"] == 1


def test_save_setting_refuses_unknown_names_and_bad_values(tmp_path):
    with pytest.raises(SettingsError):
        save_setting("NOPE", "x", str(tmp_path / "l.py"))
    with pytest.raises(SettingsError):
        save_setting("ADB_PATH", 5, str(tmp_path / "l.py"))
    assert not (tmp_path / "l.py").exists()


def test_save_setting_to_the_real_file_updates_the_running_value(tmp_path, monkeypatch):
    f = tmp_path / "localsettings.py"
    monkeypatch.setattr(settings, "LOCAL_SETTINGS_FILE", str(f))
    monkeypatch.setattr(settings, "MAX_NAME_CHARS", settings.MAX_NAME_CHARS)  # so the value is put back after the test
    save_setting("MAX_NAME_CHARS", 60)
    assert settings.MAX_NAME_CHARS == 60


def test_the_example_template_is_valid_and_every_line_can_be_switched_on():
    import re
    import tempfile

    path = os.path.join(settings.PROJECT_DIR, "localsettings.example.py")
    text = open(path, encoding="utf-8").read()
    assert load_local_settings(path, _fresh()) == []  # all lines commented out: applies nothing
    for name in ("ADB_PATH", "STATE_FILE", "LOG_DIR"):
        assert f"# {name} =" in text, f"{name} is missing from localsettings.example.py"
    uncommented = "\n".join(re.sub(r"^# (?=[A-Z_]+ = )", "", line) for line in text.splitlines())
    with tempfile.TemporaryDirectory() as tmp:
        f = os.path.join(tmp, "localsettings.py")
        open(f, "w", encoding="utf-8").write(uncommented)
        assert {"ADB_PATH", "STATE_FILE", "LOG_DIR", "COPY_JOBS"} <= set(load_local_settings(f, _fresh()))


def test_config_py_holds_every_default_except_the_machine_specific_paths():
    from filesync import config

    in_config = {n for n in dir(config) if n.isupper()}
    machine_specific = {"ADB_PATH", "STATE_FILE", "LOG_DIR", "WSL_ADB_GLOB"}
    assert not (in_config & machine_specific)  # no paths in the committed file
    assert set(settings._DEFAULTS) == in_config | machine_specific


def test_localsettings_wins_over_config_py(tmp_path):
    from filesync import config

    f = tmp_path / "localsettings.py"
    f.write_text("MAX_NAME_CHARS = 42\n", encoding="utf-8")
    target = _fresh()
    assert target["MAX_NAME_CHARS"] == config.MAX_NAME_CHARS == 100
    load_local_settings(str(f), target)
    assert target["MAX_NAME_CHARS"] == 42 and target["COPY_JOBS"] == config.COPY_JOBS  # others keep the default


def test_config_py_is_committed_not_ignored():
    ignore = open(os.path.join(settings.PROJECT_DIR, ".gitignore"), encoding="utf-8").read().splitlines()
    assert not any(line.strip().rstrip("/") in ("config.py", "filesync/config.py", "filesync") for line in ignore)
    assert os.path.exists(os.path.join(settings.PROJECT_DIR, "filesync", "config.py"))


def test_the_real_localsettings_file_is_gitignored():
    ignore = open(os.path.join(settings.PROJECT_DIR, ".gitignore"), encoding="utf-8").read().splitlines()
    assert "localsettings.py" in ignore
