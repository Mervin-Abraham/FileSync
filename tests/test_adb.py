import shlex
import subprocess
from unittest.mock import MagicMock, patch

import pytest

from filesync.adb import (
    normalize_adb_input,
    build_shell_command,
    default_adb_path,
    ensure_remote_parent,
    list_files_from_find,
    list_remote_files,
    parse_devices,
    pull,
    push,
    remote_exists,
    remote_size,
    resolve_adb_path,
    run_shell,
)


def test_resolve_prefers_the_adb_path_setting(tmp_path):
    fake = tmp_path / "adb.exe"
    fake.write_text("")
    path = resolve_adb_path(env={}, adb_path=str(fake), exists=lambda p: p == str(fake), which=lambda _: None)
    assert path == str(fake)


def test_default_adb_path_uses_localappdata():
    path = default_adb_path({"LOCALAPPDATA": r"D:\Local"})
    assert path == r"D:\Local\Android\Sdk\platform-tools\adb.exe"


def test_default_adb_path_falls_back_to_userprofile():
    path = default_adb_path({"USERPROFILE": r"C:\Users\someone"})
    assert path == r"C:\Users\someone\AppData\Local\Android\Sdk\platform-tools\adb.exe"


def test_resolve_uses_default_when_present():
    env = {"LOCALAPPDATA": r"D:\Local"}
    expected = default_adb_path(env)
    path = resolve_adb_path(env=env, exists=lambda p: p == expected, which=lambda _: None, platform="win32")
    assert path == expected


def test_resolve_raises_when_missing():
    with pytest.raises(FileNotFoundError, match="ADB_PATH in localsettings.py"):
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


def test_build_shell_command_quotes_parts_with_spaces():
    command = build_shell_command("stat", "-c", "%s", "--", "/sdcard/My File.jpg")
    assert command[0] == "sh"
    assert command[1] == "-c"
    assert shlex.quote("/sdcard/My File.jpg") in command[2]
    # round-trips back to the original tokens when a shell parses it
    assert shlex.split(command[2]) == ["stat", "-c", "%s", "--", "/sdcard/My File.jpg"]


def test_build_shell_command_leaves_safe_tokens_unquoted():
    command = build_shell_command("touch", "-m", "-d", "@1700000123", "/sdcard/photo.jpg")
    assert command == ["sh", "-c", "touch -m -d @1700000123 /sdcard/photo.jpg"]


@patch("filesync.adb.subprocess.run")
def test_remote_exists_quotes_spaced_path(mock_run):
    mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")
    remote_exists("adb", "serial", "/sdcard/DCIM/My Photo.jpg")

    argv = mock_run.call_args[0][0]
    assert argv[:4] == ["adb", "-s", "serial", "shell"]
    assert len(argv) == 5
    command = argv[4]
    assert shlex.quote("/sdcard/DCIM/My Photo.jpg") in command
    assert shlex.split(command) == ["ls", "/sdcard/DCIM/My Photo.jpg"]


@patch("filesync.adb.subprocess.run")
def test_remote_size_quotes_spaced_path(mock_run):
    mock_run.return_value = MagicMock(returncode=0, stdout="123\n", stderr="")
    remote_size("adb", "serial", "/sdcard/DCIM/My Photo.jpg")

    argv = mock_run.call_args[0][0]
    assert len(argv) == 5
    command = argv[4]
    assert shlex.quote("/sdcard/DCIM/My Photo.jpg") in command
    assert shlex.split(command) == ["stat", "-c", "%s", "/sdcard/DCIM/My Photo.jpg"]


@patch("filesync.adb.subprocess.run")
def test_list_remote_files_quotes_root_with_spaces(mock_run):
    mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")
    list_remote_files("adb", "serial", "/sdcard/My Folder")

    argv = mock_run.call_args[0][0]
    assert argv[:4] == ["adb", "-s", "serial", "shell"]
    assert len(argv) == 5
    command = argv[4]
    assert shlex.quote("/sdcard/My Folder") in command
    assert command.startswith("find ")


@patch("filesync.adb.run_shell")
def test_list_remote_files_keeps_stdout_on_nonzero_returncode(mock_run_shell):
    mock_run_shell.return_value = MagicMock(
        returncode=1,
        stdout="/sdcard/DCIM/a.jpg\n",
        stderr="find: /sdcard/DCIM/locked: Permission denied\n",
    )
    files = list_remote_files("adb", "serial", "/sdcard/DCIM")
    assert files == ["a.jpg"]


@patch("filesync.adb.subprocess.run")
def test_run_shell_passes_one_string_so_adb_does_not_split_sh_c(mock_run):
    """Regression: adb shell joins argv with spaces, turning
    ``sh -c ls '/sdcard/'`` into ``ls`` of Android root."""
    mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")
    run_shell("adb", "serial", build_shell_command("ls", "-1p", "/sdcard/"))
    argv = mock_run.call_args[0][0]
    assert argv[:4] == ["adb", "-s", "serial", "shell"]
    assert len(argv) == 5
    assert argv[4:6] != ["sh", "-c"]
    assert shlex.split(argv[4]) == ["ls", "-1p", "/sdcard/"]
    kwargs = mock_run.call_args.kwargs
    assert kwargs["encoding"] == "utf-8"
    assert kwargs["errors"] == "replace"


@patch("filesync.adb.run_shell")
def test_ensure_remote_parent_mkdir_p(mock_run_shell):
    mock_run_shell.return_value = MagicMock(returncode=0, stdout="", stderr="")
    ensure_remote_parent("adb", "serial", "/sdcard/DCIM/Camera/pic.jpg")
    args = mock_run_shell.call_args[0]
    assert args[0] == "adb"
    assert args[2][:2] == ["sh", "-c"]
    assert shlex.split(args[2][2]) == ["mkdir", "-p", "/sdcard/DCIM/Camera"]


@patch("filesync.adb.subprocess.Popen")
def test_pull_and_push_hide_adb_byte_output(mock_popen):
    mock_popen.return_value.communicate.return_value = ("", "")
    mock_popen.return_value.returncode = 0
    pull("adb", "serial", "/sdcard/a.jpg", r"D:\a.jpg")
    push("adb", "serial", r"D:\a.jpg", "/sdcard/a.jpg")
    assert mock_popen.call_count == 2
    for call in mock_popen.call_args_list:
        assert call.kwargs["stdout"] is subprocess.PIPE
        assert call.kwargs["stderr"] is subprocess.PIPE


@patch("filesync.adb.subprocess.Popen")
def test_transfer_failure_raises_called_process_error(mock_popen):
    mock_popen.return_value.communicate.return_value = ("", "boom")
    mock_popen.return_value.returncode = 1
    with pytest.raises(subprocess.CalledProcessError):
        push("adb", "serial", "/a", "/sdcard/a")


def test_terminate_active_transfers_stops_running_process():
    import sys
    import threading
    import time

    from filesync.adb import _run_transfer, terminate_active_transfers

    errors = []

    def run():
        try:
            _run_transfer([sys.executable, "-c", "import time; time.sleep(60)"])
        except subprocess.CalledProcessError as exc:
            errors.append(exc)

    thread = threading.Thread(target=run)
    thread.start()
    time.sleep(0.5)
    started = time.perf_counter()
    terminate_active_transfers()
    thread.join(timeout=10)
    assert not thread.is_alive()
    assert time.perf_counter() - started < 8
    assert len(errors) == 1


@patch("filesync.adb.run_shell")
def test_remote_tree_bytes_parses_du_sk(mock_run_shell):
    mock_run_shell.return_value = MagicMock(returncode=0, stdout="4096\t/sdcard/DCIM\n", stderr="")
    from filesync.adb import remote_tree_bytes

    assert remote_tree_bytes("adb", "serial", "/sdcard/DCIM") == 4096 * 1024


def test_default_candidates_linux_and_android_home():
    from filesync.adb import default_adb_candidates

    env = {"HOME": "/home/u", "ANDROID_HOME": "/opt/sdk"}
    assert default_adb_candidates(env, platform="linux", wsl=False) == [
        "/opt/sdk/platform-tools/adb",
        "/home/u/Android/Sdk/platform-tools/adb",
    ]


def test_default_candidates_macos():
    from filesync.adb import default_adb_candidates

    assert default_adb_candidates({"HOME": "/Users/u"}, platform="darwin", wsl=False) == [
        "/Users/u/Library/Android/sdk/platform-tools/adb"
    ]


def test_default_candidates_windows_uses_exe():
    from filesync.adb import default_adb_candidates

    out = default_adb_candidates({"LOCALAPPDATA": r"D:\L", "ANDROID_SDK_ROOT": r"D:\sdk"}, platform="win32")
    assert out == [r"D:\sdk\platform-tools\adb.exe", r"D:\L\Android\Sdk\platform-tools\adb.exe"]


def test_resolve_falls_back_to_path_on_linux():
    path = resolve_adb_path(
        env={"HOME": "/home/u"},
        exists=lambda _p: False,
        which=lambda _: "/usr/bin/adb",
        platform="linux",
        wsl=False,
    )
    assert path == "/usr/bin/adb"


def test_wsl_prefers_windows_adb_exe(monkeypatch):
    from filesync import settings
    from filesync.adb import default_adb_candidates

    monkeypatch.setattr(settings, "WSL_ADB_GLOB", "/mnt/c/Users/*/AppData/Local/Android/Sdk/platform-tools/adb.exe")
    out = default_adb_candidates(
        {"HOME": "/home/u"},
        platform="linux",
        wsl=True,
        globber=lambda _p: ["/mnt/c/Users/x/AppData/Local/Android/Sdk/platform-tools/adb.exe"],
    )
    assert out[0].endswith("/adb.exe")
    assert out[-1] == "/home/u/Android/Sdk/platform-tools/adb"


def test_wsl_does_not_look_for_a_windows_adb_until_a_path_is_configured():
    from filesync.adb import default_adb_candidates

    out = default_adb_candidates({"HOME": "/home/u"}, platform="linux", wsl=True, globber=lambda _p: ["/should/not/be/used"])
    assert out == ["/home/u/Android/Sdk/platform-tools/adb"]


def test_resolve_wsl_uses_adb_exe_from_path():
    path = resolve_adb_path(
        env={"HOME": "/h"},
        exists=lambda _p: False,
        which=lambda name: {"adb.exe": "/mnt/c/x/adb.exe", "adb": "/usr/bin/adb"}.get(name),
        platform="linux",
        wsl=True,
        globber=lambda _p: [],
    )
    assert path == "/mnt/c/x/adb.exe"


def test_local_path_for_adb_converts_only_for_exe_under_wsl():
    from filesync.adb import local_path_for_adb

    conv = lambda p: "C:\\" + p.removeprefix("/mnt/c/").replace("/", "\\")
    kw = {"convert": conv, "host_is_windows": False}
    assert local_path_for_adb("/usr/bin/adb", "/mnt/c/a/b.mkv", **kw) == "/mnt/c/a/b.mkv"
    assert local_path_for_adb("/mnt/c/x/adb.exe", "/mnt/c/a/b.mkv", **kw) == "C:\\a\\b.mkv"
    # On a real Windows host adb.exe takes native paths unchanged.
    assert local_path_for_adb("C:\\x\\adb.exe", "C:\\a\\b.mkv", convert=conv, host_is_windows=True) == "C:\\a\\b.mkv"


def test_push_passes_converted_path(monkeypatch):
    import filesync.adb as adb_mod

    calls = []
    monkeypatch.setattr(adb_mod, "_run_transfer", lambda argv: calls.append(argv))
    monkeypatch.setattr(adb_mod, "local_path_for_adb", lambda adb, p, convert=None: "CONVERTED")
    adb_mod.push("adb", "S", "/mnt/c/f.bin", "/sdcard/f.bin")
    adb_mod.pull("adb", "S", "/sdcard/f.bin", "/mnt/c/g.bin")
    assert calls[0] == ["adb", "-s", "S", "push", "CONVERTED", "/sdcard/f.bin"]
    assert calls[1] == ["adb", "-s", "S", "pull", "/sdcard/f.bin", "CONVERTED"]


def test_windows_path_to_wsl():
    from filesync.paths import windows_path_to_wsl

    assert windows_path_to_wsl(r"C:\Users\me\adb.exe") == "/mnt/c/Users/me/adb.exe"
    assert windows_path_to_wsl("/usr/bin/adb") == "/usr/bin/adb"


@patch("filesync.adb.subprocess.Popen")
def test_transfer_kills_adb_when_interrupted(mock_popen):
    from filesync import adb as adb_mod

    proc = mock_popen.return_value
    proc.communicate.side_effect = KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        push("adb", "serial", "/a", "/sdcard/a")
    proc.kill.assert_called_once()
    proc.wait.assert_called_once()
    assert proc not in adb_mod._active_transfers


@patch("filesync.adb.run_shell")
def test_remote_dir_exists_reads_marker_not_exit_status(mock_run_shell):
    from filesync.adb import remote_dir_exists

    cases = (
        ("FILESYNC_DIR_YES\n", 0, True),
        ("FILESYNC_DIR_NO\n", 0, False),
        ("", 1, None),  # adb itself failed: "no devices/emulators found" exits 1 too
        ("", 255, None),
    )
    for out, code, expected in cases:
        mock_run_shell.return_value = MagicMock(returncode=code, stdout=out, stderr="")
        assert remote_dir_exists("adb", "S", "/sdcard/x") is expected


def test_connection_loss_detection_and_adb_error_message():
    import subprocess

    from filesync.adb import AdbTransferError, looks_like_connection_loss

    assert looks_like_connection_loss("adb.exe: device offline")
    assert looks_like_connection_loss("error: no devices/emulators found")
    assert looks_like_connection_loss("adb: error: failed to get feature set: device unauthorized")
    assert not looks_like_connection_loss("adb: error: failed to copy 'x' to '/sdcard/y': remote secure_mkdirs failed")
    assert not looks_like_connection_loss("")

    err = AdbTransferError(
        1, ["adb", "-s", "S", "push", "a", "b"], output="", stderr="adb: error: failed to copy 'a' to 'b': No space left on device\n"
    )
    assert isinstance(err, subprocess.CalledProcessError)
    assert str(err) == "adb push failed: adb: error: failed to copy 'a' to 'b': No space left on device"
    assert "exit status 7" in str(AdbTransferError(7, ["adb", "-s", "S", "pull", "a", "b"]))


@patch("filesync.adb.run_shell")
def test_list_remote_file_sizes_is_relative_and_none_on_failure(mock_run_shell):
    from filesync.adb import list_remote_file_sizes

    mock_run_shell.return_value = MagicMock(
        returncode=0, stdout="100 /sdcard/Movies/Binge/A/x.mkv\n7 /sdcard/Movies/Binge/y.mp4\n", stderr=""
    )
    assert list_remote_file_sizes("adb", "S", "/sdcard/Movies/Binge/") == {"A/x.mkv": 100, "y.mp4": 7}
    mock_run_shell.return_value = MagicMock(returncode=1, stdout="", stderr="no devices")
    assert list_remote_file_sizes("adb", "S", "/sdcard/x") is None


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
