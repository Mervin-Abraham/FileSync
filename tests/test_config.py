from filesync.config import load_env_file, normalize_adb_input, save_env_value


def test_load_env_file_parses_and_does_not_override(tmp_path):
    f = tmp_path / ".env"
    f.write_text('# c\nADB_PATH="C:\\my tools\\adb.exe"\nexport OTHER=1\nEMPTY=\nKEPT=file\n', encoding="utf-8")
    env = {"KEPT": "real"}
    applied = load_env_file(str(f), env)
    assert env["ADB_PATH"] == "C:\\my tools\\adb.exe"
    assert env["OTHER"] == "1"
    assert env["KEPT"] == "real"
    assert "EMPTY" not in env
    assert set(applied) == {"ADB_PATH", "OTHER"}


def test_load_env_file_missing_is_fine(tmp_path):
    assert load_env_file(str(tmp_path / "nope"), {}) == {}


def test_save_env_value_creates_updates_and_quotes(tmp_path):
    f = tmp_path / ".env"
    save_env_value("ADB_PATH", "/usr/bin/adb", str(f))
    save_env_value("OTHER", "x", str(f))
    save_env_value("ADB_PATH", "/opt/my tools/adb", str(f))
    lines = f.read_text(encoding="utf-8").splitlines()
    assert lines == ['ADB_PATH="/opt/my tools/adb"', "OTHER=x"]
    env = {}
    load_env_file(str(f), env)
    assert env["ADB_PATH"] == "/opt/my tools/adb"


def test_normalize_adb_input_file_and_folder(tmp_path):
    import sys

    exe = tmp_path / ("adb.exe" if sys.platform == "win32" else "adb")
    exe.write_text("")
    assert normalize_adb_input(str(exe)) == str(exe)
    assert normalize_adb_input(f'"{tmp_path}"') == str(exe)
    assert normalize_adb_input(str(tmp_path / "missing")) is None
    assert normalize_adb_input("") is None


def test_normalize_adb_input_windows_path_inside_wsl(tmp_path, monkeypatch):
    seen = {}

    def fake_exists(p):
        seen.setdefault("checked", []).append(p)
        return p == "/mnt/c/platform-tools/adb.exe"

    out = normalize_adb_input(r"C:\platform-tools\adb", exists=fake_exists, isdir=lambda p: False, platform="linux")
    assert out == "/mnt/c/platform-tools/adb.exe"


def test_normalize_adb_input_adds_exe_on_windows(tmp_path):
    exe = tmp_path / "adb.exe"
    exe.write_text("")
    assert normalize_adb_input(str(tmp_path / "adb"), platform="win32") == str(exe)
