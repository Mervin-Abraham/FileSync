import os

import pytest

from filesync import settings

from FileSync import parse_kind, prompt_kind, select_device


def test_parse_kind():
    assert parse_kind("MTP") == "mtp"
    assert parse_kind(" local ") == "local"
    with pytest.raises(ValueError):
        parse_kind("usb")


def test_prompt_kind_retries_on_invalid_input_instead_of_crashing():
    answers = iter(["usb", "", " local "])
    result = prompt_kind("source", ask=lambda _prompt: next(answers))
    assert result == "local"


def test_prompt_kind_returns_immediately_on_first_valid_input():
    calls = []

    def ask(prompt):
        calls.append(prompt)
        return "mtp"

    assert prompt_kind("destination", ask=ask) == "mtp"
    assert len(calls) == 1


def test_prompt_kind_accepts_numbered_choice():
    assert prompt_kind("source", ask=lambda _prompt: "1") == "mtp"
    assert prompt_kind("source", ask=lambda _prompt: "2") == "local"


def test_parse_ls_entries_splits_dirs_and_files():
    from FileSync import parse_ls_entries

    dirs, files = parse_ls_entries("DCIM/\nDownload/\nphoto.jpg\n")
    assert dirs == ["DCIM", "Download"]
    assert files == 1


def test_parse_ls_entries_includes_hidden_and_skips_dot_dot():
    from FileSync import parse_ls_entries

    dirs, files = parse_ls_entries("./\n../\n.thumbnails/\n.nomedia\nDCIM/\n")
    assert dirs == [".thumbnails", "DCIM"]
    assert files == 1


def test_mtp_listing_requests_hidden_names(monkeypatch):
    from FileSync import _mtp_listing

    calls = []

    def fake_run_shell(_adb, _serial, args):
        calls.append(args)
        return type("R", (), {"returncode": 0, "stdout": "./\n../\n.thumbnails/\nDCIM/\n", "stderr": ""})()

    monkeypatch.setattr("FileSync.run_shell", fake_run_shell)
    dirs, files = _mtp_listing("adb", "serial", "/sdcard/")
    assert calls[0][:2] == ["sh", "-c"]
    assert "-1ap" in calls[0][2]
    assert dirs == [".thumbnails", "DCIM"]
    assert files == 0


def test_traverse_mtp_uses_folder_numbers(monkeypatch):
    from FileSync import traverse_mtp_directories

    listings = {
        "/sdcard/": "DCIM/\nDownload/\n",
        "/sdcard/DCIM/": "Camera/\n",
    }

    def fake_run_shell(_adb, _serial, args):
        command = args[2] if args[:2] == ["sh", "-c"] else " ".join(args)
        path = command.split()[-1].strip("'")
        stdout = listings.get(path, "")
        return type("R", (), {"returncode": 0, "stdout": stdout, "stderr": ""})()

    monkeypatch.setattr("FileSync.run_shell", fake_run_shell)
    answers = iter(["1", "0"])
    path = traverse_mtp_directories("adb", "serial", ask=lambda _p: next(answers))
    assert path == "/sdcard/DCIM/"


def test_traverse_mtp_b_goes_up_then_select(monkeypatch):
    from FileSync import traverse_mtp_directories

    listings = {
        "/sdcard/": "DCIM/\n",
        "/sdcard/DCIM/": "Camera/\n",
    }

    def fake_run_shell(_adb, _serial, args):
        command = args[2] if args[:2] == ["sh", "-c"] else " ".join(args)
        path = command.split()[-1].strip("'")
        stdout = listings.get(path, "")
        return type("R", (), {"returncode": 0, "stdout": stdout, "stderr": ""})()

    monkeypatch.setattr("FileSync.run_shell", fake_run_shell)
    answers = iter(["1", "b", "0"])
    path = traverse_mtp_directories("adb", "serial", ask=lambda _p: next(answers))
    assert path == "/sdcard/"


def test_traverse_mtp_b_at_root_returns_none(monkeypatch):
    from FileSync import traverse_mtp_directories

    def fake_run_shell(_adb, _serial, args):
        return type("R", (), {"returncode": 0, "stdout": "DCIM/\n", "stderr": ""})()

    monkeypatch.setattr("FileSync.run_shell", fake_run_shell)
    path = traverse_mtp_directories("adb", "serial", ask=lambda _p: "b")
    assert path is None


def test_phone_folder_listing_does_not_run_du(monkeypatch):
    from FileSync import list_phone_directories

    commands = []

    def fake_run_shell(_adb, _serial, args):
        command = args[2] if args[:2] == ["sh", "-c"] else " ".join(args)
        commands.append(command)
        return type("R", (), {"returncode": 0, "stdout": "DCIM/\nDownload/\nphoto.jpg\n", "stderr": ""})()

    monkeypatch.setattr("FileSync.run_shell", fake_run_shell)
    dirs = list_phone_directories("adb", "serial", "/sdcard/")
    assert dirs == ["DCIM", "Download"]
    assert commands
    assert all("du " not in command and not command.startswith("du") for command in commands)


def test_prompt_kind_back_when_allowed():
    from FileSync import prompt_kind

    assert prompt_kind("destination", ask=lambda _p: "b", allow_back=True) is None


def test_prompt_local_directory_back():
    from FileSync import prompt_local_directory

    assert prompt_local_directory("source", ask=lambda _p: "b") is None


def test_select_device_back():
    from FileSync import select_device

    assert select_device([("AAA", None), ("BBB", None)], choose=lambda _p: "b") is None


def test_parse_ignore_choice():
    from FileSync import parse_ignore_choice

    assert parse_ignore_choice("0") == ("done", None)
    assert parse_ignore_choice("b") == ("back", None)
    assert parse_ignore_choice("s") == ("toggle_current", None)
    assert parse_ignore_choice("1") == ("open", 1)
    assert parse_ignore_choice("s1") == ("unknown", None)


def test_prompt_ignore_mode():
    from FileSync import prompt_ignore_mode

    assert prompt_ignore_mode(ask=lambda _p: "1") == "ignore"
    assert prompt_ignore_mode(ask=lambda _p: "2") == "all"
    assert prompt_ignore_mode(ask=lambda _p: "b") == "back"


def test_prompt_ignore_folders_toggle_and_done(tmp_path):
    from FileSync import Endpoint, prompt_ignore_folders

    src = tmp_path / "src"
    (src / "Android").mkdir(parents=True)
    (src / "DCIM").mkdir()
    answers = iter(["1", "2", "0"])
    result = prompt_ignore_folders(Endpoint("local", str(src)), None, ask=lambda _p: next(answers))
    assert result == ["Android"]


def test_prompt_ignore_folders_look_inside_then_skip(tmp_path):
    from FileSync import Endpoint, prompt_ignore_folders

    src = tmp_path / "src"
    (src / "Android" / "data").mkdir(parents=True)
    (src / "DCIM").mkdir()
    answers = iter(["1", "1", "s", "0"])
    result = prompt_ignore_folders(Endpoint("local", str(src)), None, ask=lambda _p: next(answers))
    assert result == ["Android"]


def test_prompt_skip_folder_action():
    from FileSync import prompt_skip_folder_action

    assert prompt_skip_folder_action("DCIM", False, ask=lambda _p: "1") == "open"
    assert prompt_skip_folder_action("DCIM", False, ask=lambda _p: "2") == "skip"
    assert prompt_skip_folder_action("DCIM", True, ask=lambda _p: "2") == "unskip"
    assert prompt_skip_folder_action("DCIM", False, ask=lambda _p: "b") == "back"



def test_prompt_next_choices():
    from FileSync import prompt_next

    assert prompt_next(ask=lambda _p: "1") == "again"
    assert prompt_next(ask=lambda _p: "2") == "quit"


def test_prompt_reuse_dest():
    from FileSync import Endpoint, prompt_reuse_dest

    dest = Endpoint("local", r"D:\backup")
    assert prompt_reuse_dest(dest, ask=lambda _p: "1") == "same"
    assert prompt_reuse_dest(dest, ask=lambda _p: "2") == "new"
    assert prompt_reuse_dest(dest, ask=lambda _p: "b") == "back"


def test_wrapped_dest_joins_prefix():
    from FileSync import Endpoint, wrapped_dest

    local = Endpoint("local", r"D:\backup")
    assert wrapped_dest(local, "DCIM").path == os.path.join(r"D:\backup", "DCIM")
    phone = Endpoint("mtp", "/sdcard/", device="X")
    assert wrapped_dest(phone, "DCIM").path == "/sdcard/DCIM/"
    assert wrapped_dest(local, "") is local


def test_confirm_copy_accepts_start_and_cancel():
    from FileSync import Endpoint, confirm_copy

    src = Endpoint("local", r"C:\src")
    dst = Endpoint("local", r"C:\dst")
    assert confirm_copy(src, dst, ask=lambda _p: "1") == "start"
    assert confirm_copy(src, dst, ask=lambda _p: "2") == "cancel"
    assert confirm_copy(src, dst, ask=lambda _p: "b") == "back"


def test_select_device_auto_when_one():
    assert select_device([("SERIAL1", "Pixel")], choose=lambda _: "99") == "SERIAL1"


def test_select_device_uses_number():
    answers = iter(["3", "2"])
    serial = select_device(
        [("AAA", None), ("BBB", "Pixel_7")],
        choose=lambda _prompt: next(answers),
    )
    assert serial == "BBB"


def test_prompt_local_directory_browse_unavailable_falls_back_to_menu(tmp_path):
    from FileSync import prompt_local_directory

    answers = iter(["1", "2", str(tmp_path)])
    result = prompt_local_directory("source", ask=lambda _p: next(answers), browse=lambda _t, initialdir=None: "")
    assert result == str(tmp_path)


def test_select_local_directory_without_tkinter_returns_empty(monkeypatch):
    import FileSync

    monkeypatch.setattr(FileSync, "Tk", None)  # what the top-level import leaves behind without python3-tk
    assert FileSync.select_local_directory("x") == ""


def test_resolve_adb_or_prompt_saves_path(tmp_path, monkeypatch):
    import FileSync

    import sys

    exe = tmp_path / ("adb.exe" if sys.platform == "win32" else "adb")
    exe.write_text("")
    local = tmp_path / "localsettings.py"
    monkeypatch.setattr(FileSync, "resolve_adb_path", lambda: (_ for _ in ()).throw(FileNotFoundError("nope")))
    monkeypatch.setattr(FileSync, "save_setting", lambda name, value: settings.save_setting(name, value, str(local)))
    answers = iter(["n", str(tmp_path / "bad"), str(tmp_path)])  # no browser, a wrong path, then the right one
    result = FileSync.resolve_adb_or_prompt(ask=lambda _p: next(answers), open_url=lambda _u: True)
    assert result == str(exe)
    assert settings.ADB_PATH == str(exe)  # used straight away in this run
    assert f"ADB_PATH = {str(exe)!r}" in local.read_text(encoding="utf-8")


def test_resolve_adb_or_prompt_blank_cancels(monkeypatch):
    import FileSync

    monkeypatch.setattr(FileSync, "resolve_adb_path", lambda: (_ for _ in ()).throw(FileNotFoundError("nope")))
    assert FileSync.resolve_adb_or_prompt(ask=lambda _p: "", open_url=lambda _u: True) is None


def test_missing_adb_points_to_googles_download_and_can_open_it(monkeypatch, capsys):
    import FileSync

    monkeypatch.setattr(FileSync, "resolve_adb_path", lambda: (_ for _ in ()).throw(FileNotFoundError("nope")))
    monkeypatch.setattr(FileSync, "is_wsl", lambda: False)
    monkeypatch.setattr(FileSync.sys, "platform", "darwin")
    opened = []
    answers = iter(["", ""])  # open the browser (default yes), then cancel the path prompt
    result = FileSync.resolve_adb_or_prompt(ask=lambda _p: next(answers), open_url=lambda u: opened.append(u) or True)
    out = capsys.readouterr().out
    assert result is None
    assert opened == [settings.ADB_DOWNLOAD_PAGE]
    assert "platform-tools-latest-darwin.zip" in out and "brew install android-platform-tools" in out


def test_missing_adb_under_wsl_asks_for_the_windows_build(monkeypatch, capsys):
    import FileSync

    monkeypatch.setattr(FileSync, "resolve_adb_path", lambda: (_ for _ in ()).throw(FileNotFoundError("nope")))
    monkeypatch.setattr(FileSync, "is_wsl", lambda: True)
    monkeypatch.setattr(FileSync.sys, "platform", "linux")
    opened = []
    answers = iter(["n", ""])  # decline the browser, then cancel
    FileSync.resolve_adb_or_prompt(ask=lambda _p: next(answers), open_url=lambda u: opened.append(u))
    out = capsys.readouterr().out
    assert opened == []
    assert "platform-tools-latest-windows.zip" in out and "WSL" in out


def test_a_browser_that_cannot_open_does_not_stop_the_prompt(monkeypatch, capsys):
    import FileSync

    monkeypatch.setattr(FileSync, "resolve_adb_path", lambda: (_ for _ in ()).throw(FileNotFoundError("nope")))

    def broken(_url):
        raise RuntimeError("no browser")

    answers = iter(["y", ""])
    assert FileSync.resolve_adb_or_prompt(ask=lambda _p: next(answers), open_url=broken) is None
    assert "Could not open a browser" in capsys.readouterr().out


def _space(free_gb, need_gb, total_gb=100):
    from filesync.space import check_space

    gb = 1024**3
    return check_space(free_gb * gb, total_gb * gb, need_gb * gb)


def test_confirm_copy_blocks_start_when_not_enough_space():
    from FileSync import Endpoint, confirm_copy

    src, dst = Endpoint("local", "/a"), Endpoint("local", "/b")
    answers = iter(["1", "y", "2"])
    assert confirm_copy(src, dst, ask=lambda _p: next(answers), space=_space(5, 10)) == "cancel"
    assert confirm_copy(src, dst, ask=lambda _p: "b", space=_space(5, 10)) == "back"


def test_confirm_copy_allows_start_with_enough_or_unknown_space():
    from FileSync import Endpoint, confirm_copy

    src, dst = Endpoint("local", "/a"), Endpoint("local", "/b")
    assert confirm_copy(src, dst, ask=lambda _p: "1", space=_space(50, 10)) == "start"
    assert confirm_copy(src, dst, ask=lambda _p: "1", space=None, space_unknown=True) == "start"


def test_phone_listing_shows_file_sizes(monkeypatch, capsys):
    from FileSync import list_phone_directories

    def fake_run_shell(_adb, _serial, args):
        command = args[2] if args[:2] == ["sh", "-c"] else " ".join(args)
        out = "DCIM/\nmovie.mkv\n" if command.startswith("ls") else "7340032 /sdcard/Movies/movie.mkv\n"
        return type("R", (), {"returncode": 0, "stdout": out, "stderr": ""})()

    monkeypatch.setattr("FileSync.run_shell", fake_run_shell)
    assert list_phone_directories("adb", "serial", "/sdcard/Movies/") == ["DCIM"]
    out = capsys.readouterr().out
    assert "movie.mkv" in out and "7.0 MB" in out


def test_child_files_local_and_phone(tmp_path, monkeypatch):
    from FileSync import Endpoint, list_child_files

    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "a.bin").write_bytes(b"123")
    assert list_child_files(Endpoint("local", str(tmp_path)), "sub", None) == [("a.bin", 3)]
    monkeypatch.setattr("FileSync._mtp_file_sizes", lambda *a: None)
    assert list_child_files(Endpoint("mtp", "/sdcard/", "S"), "", "adb") == []


def test_skip_view_lets_you_skip_and_unskip_a_single_file(tmp_path):
    from FileSync import Endpoint, prompt_ignore_folders

    (tmp_path / "Dir").mkdir()
    (tmp_path / "big.mkv").write_bytes(b"x" * 500)
    (tmp_path / "small.txt").write_bytes(b"x" * 5)
    src = Endpoint("local", str(tmp_path))
    # 1 = Dir, files are numbered after folders, largest first: 2 = big.mkv, 3 = small.txt
    answers = iter(["2", "3", "3", "0"])
    assert prompt_ignore_folders(src, None, ask=lambda _p: next(answers)) == ["big.mkv"]


def test_skip_view_accepts_a_typed_file_name_and_rejects_bad_numbers(tmp_path):
    from FileSync import Endpoint, prompt_ignore_folders

    (tmp_path / "a b.mkv").write_bytes(b"x" * 10)
    src = Endpoint("local", str(tmp_path))
    answers = iter(["9", "a b.mkv", "0"])
    assert prompt_ignore_folders(src, None, ask=lambda _p: next(answers)) == ["a b.mkv"]


def test_skipped_file_is_left_out_of_the_job_and_labelled_without_slash(tmp_path, capsys):
    from FileSync import Endpoint
    from filesync.copy import source_job_stats
    from filesync import ui

    (tmp_path / "Dir").mkdir()
    (tmp_path / "Dir" / "in.bin").write_bytes(b"x" * 100)
    (tmp_path / "keep.bin").write_bytes(b"x" * 10)
    (tmp_path / "skip.bin").write_bytes(b"x" * 1000)
    src = Endpoint("local", str(tmp_path))
    stats = source_job_stats(src, None, ["skip.bin", "Dir"])
    assert stats["files"] == 1 and stats["bytes"] == 10 and stats["ignored"] == 2
    assert stats["ignored_file_items"] == ["skip.bin"]
    ui.recap(src, Endpoint("local", "/dst"), ignored=["skip.bin", "Dir"], stats=stats)
    out = capsys.readouterr().out
    assert "skip.bin," in out and "Dir/" in out and "skip.bin/" not in out


def test_skip_view_shows_running_total_to_copy(tmp_path, capsys):
    from FileSync import Endpoint, prompt_ignore_folders

    (tmp_path / "Dir").mkdir()
    (tmp_path / "Dir" / "in.bin").write_bytes(b"x" * 4096)
    (tmp_path / "big.bin").write_bytes(b"x" * 2048)
    (tmp_path / "small.bin").write_bytes(b"x" * 1024)
    src = Endpoint("local", str(tmp_path))
    # 1 = Dir (open submenu, 2 = skip), then 2 = big.bin, then un-skip big.bin, then done
    answers = iter(["1", "2", "2", "2", "0"])
    assert prompt_ignore_folders(src, None, ask=lambda _p: next(answers)) == ["Dir"]
    lines = [line.strip() for line in capsys.readouterr().out.splitlines() if "To copy" in line]
    assert lines[0] == "To copy  7.0 KB  (everything)"
    assert lines[1] == "To copy  3.0 KB of 7.0 KB  (skipping 4.0 KB)"
    assert lines[2] == "To copy  1.0 KB of 7.0 KB  (skipping 6.0 KB)"
    assert lines[3] == "To copy  3.0 KB of 7.0 KB  (skipping 4.0 KB)"


def test_skip_view_total_ignores_children_of_a_skipped_folder(tmp_path, capsys):
    from FileSync import Endpoint, prompt_ignore_folders

    (tmp_path / "Dir" / "Sub").mkdir(parents=True)
    (tmp_path / "Dir" / "Sub" / "a.bin").write_bytes(b"x" * 1024)
    (tmp_path / "Dir" / "b.bin").write_bytes(b"x" * 1024)
    (tmp_path / "keep.bin").write_bytes(b"x" * 1024)
    src = Endpoint("local", str(tmp_path))
    # open Dir, skip Sub (1, then 2), skip whole Dir with s (goes up), done
    answers = iter(["1", "1", "1", "2", "s", "0"])
    result = prompt_ignore_folders(src, None, ask=lambda _p: next(answers))
    assert result == ["Dir"]
    last = [line.strip() for line in capsys.readouterr().out.splitlines() if "To copy" in line][-1]
    assert last == "To copy  1.0 KB of 3.0 KB  (skipping 2.0 KB)"


def _never_ask(_p):
    raise AssertionError("should not have asked")


def test_dest_folder_not_asked_when_it_exists_or_cannot_be_checked(tmp_path):
    from FileSync import Endpoint, prompt_dest_folder

    (tmp_path / "Binge").mkdir()
    dest = Endpoint("local", str(tmp_path))
    assert prompt_dest_folder(dest, "Binge", None, ask=_never_ask) == "Binge"
    assert prompt_dest_folder(dest, "", None, ask=_never_ask) == ""  # no wrap folder in use
    assert prompt_dest_folder(dest, "Gone", None, ask=_never_ask, exists=lambda *a: None) == "Gone"


def test_dest_folder_create_with_original_name(tmp_path):
    from FileSync import Endpoint, prompt_dest_folder

    dest = Endpoint("local", str(tmp_path))
    assert prompt_dest_folder(dest, "Binge", None, ask=lambda _p: "1") == "Binge"


def test_dest_folder_new_name_is_validated_then_used(tmp_path, capsys):
    from FileSync import Endpoint, prompt_dest_folder

    dest = Endpoint("local", str(tmp_path))
    answers = iter(["2", "", "2", "a/b", "2", "..", "2", "  My Shows  "])
    assert prompt_dest_folder(dest, "Binge", None, ask=lambda _p: next(answers)) == "My Shows"
    out = capsys.readouterr().out
    assert "can't contain" in out and "not a folder name" in out


def test_dest_folder_copy_straight_in_or_back(tmp_path):
    from FileSync import Endpoint, prompt_dest_folder

    dest = Endpoint("local", str(tmp_path))
    assert prompt_dest_folder(dest, "Binge", None, ask=lambda _p: "3") == ""
    assert prompt_dest_folder(dest, "Binge", None, ask=lambda _p: "b") is None
    answers = iter(["9", "1"])
    assert prompt_dest_folder(dest, "Binge", None, ask=lambda _p: next(answers)) == "Binge"


def test_dest_folder_on_phone_checks_with_test_d(monkeypatch):
    import FileSync
    from FileSync import Endpoint, dest_folder_exists

    seen = []
    monkeypatch.setattr(FileSync, "remote_dir_exists", lambda adb, serial, path: seen.append(path) or False)
    dest = Endpoint("mtp", "/sdcard/Movies/", "SER")
    assert dest_folder_exists(dest, "Binge", "adb") is False
    assert [x.rstrip("/") for x in seen] == ["/sdcard/Movies/Binge"]
    assert dest_folder_exists(dest, "Binge", None) is None


def test_folder_name_rules():
    from FileSync import folder_name_problem

    assert folder_name_problem("Binge 2026 [x265]") == ""
    assert folder_name_problem("Dune: Prophecy") == ""  # fine on a phone or Linux
    assert "Windows" in folder_name_problem("Dune: Prophecy", windows_rules=True)
    assert "Windows" in folder_name_problem("trailing.", windows_rules=True)
    assert folder_name_problem("a\\b") and folder_name_problem("") and folder_name_problem("x\x01")
