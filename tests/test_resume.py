"""Ordered copying, pause/resume, and continuing half-copied files."""

import os
import stat
import sys
import threading
from unittest.mock import MagicMock

import pytest

import filesync.copy as copy_mod
from filesync import adb as adb_mod
from filesync.control import KeyListener, TransferControl, control
from filesync.copy import Endpoint
from filesync.paths import natural_key

MIB = 1024 * 1024


@pytest.fixture(autouse=True)
def _fresh_control():
    control.reset()
    yield
    control.reset()


def test_natural_order_is_first_to_last_folder_by_folder():
    names = [
        "Show/S01/E10.mkv", "Show/S01/E2.mkv", "show/S01/e1.mkv", "Show/S02/E1.mkv",
        "Show/Extras/b.mkv", "Show/S01/E3 - Title (2024).mkv",
    ]
    ordered = sorted(names, key=natural_key)
    assert ordered == [
        "Show/Extras/b.mkv", "show/S01/e1.mkv", "Show/S01/E2.mkv",
        "Show/S01/E3 - Title (2024).mkv", "Show/S01/E10.mkv", "Show/S02/E1.mkv",
    ]


def test_local_source_files_are_listed_in_natural_order(tmp_path):
    for name in ("E10.mkv", "E2.mkv", "E1.mkv"):
        (tmp_path / name).write_bytes(b"x")
    assert copy_mod.list_source_files(Endpoint("local", str(tmp_path)), None) == ["E1.mkv", "E2.mkv", "E10.mkv"]


def test_resume_offset_drops_the_torn_tail_and_never_trusts_oversize():
    f = copy_mod._resume_offset
    assert f(None, 100 * MIB) == 0 and f(0, 100 * MIB) == 0
    assert f(300, 100 * MIB) == 0  # under 1 MiB: start over
    assert f(5 * MIB, 100 * MIB) == 4 * MIB  # always at least the last MiB is re-sent
    assert f(5 * MIB + 1, 100 * MIB) == 5 * MIB
    assert f(100 * MIB, 100 * MIB) == 100 * MIB  # complete, only needs renaming
    assert f(101 * MIB, 100 * MIB) == 0  # bigger than the source: wrong file
    assert f(5 * MIB, None) == 0


def test_partials_are_resumable_only_for_files_still_needed_and_not_oversize():
    sizes = {
        "a.mkv": 100, "a.mkv.filesync.partial": 40,       # needed, half done -> resume
        "b.mkv": 50, "b.mkv.filesync.partial": 10,        # b is finished already -> stale
        "gone.mkv.filesync.partial": 5,                   # no longer in the job -> stale
        "big.mkv.filesync.partial": 500,                  # larger than the source -> stale
        "empty.mkv.filesync.partial": 0,                  # nothing to continue -> stale
    }
    source = {"a.mkv": 100, "b.mkv": 50, "big.mkv": 100, "empty.mkv": 10}
    resumable, stale = copy_mod.classify_partials(sizes, source, ["a.mkv", "big.mkv", "empty.mkv"])
    assert resumable == {"a.mkv": 40}
    assert stale == {
        "b.mkv.filesync.partial": 10, "gone.mkv.filesync.partial": 5,
        "big.mkv.filesync.partial": 500, "empty.mkv.filesync.partial": 0,
    }


def test_job_stats_count_resumable_bytes_as_already_sent(tmp_path):
    src, dst = tmp_path / "src", tmp_path / "dst" / "Show"
    src.mkdir()
    dst.mkdir(parents=True)
    (src / "E1.mkv").write_bytes(b"x" * 100)
    (src / "E2.mkv").write_bytes(b"x" * 200)
    (dst / "E1.mkv").write_bytes(b"x" * 100)                      # finished
    (dst / "E2.mkv.filesync.partial").write_bytes(b"x" * 60)      # half done
    (dst / "old.bin.filesync.partial").write_bytes(b"x" * 9)      # orphan
    stats = copy_mod.source_job_stats(
        Endpoint("local", str(src)), None, [], dest=Endpoint("local", str(tmp_path / "dst")), dest_prefix="Show"
    )
    assert stats["copy_relpaths"] == ["E2.mkv"]
    assert (stats["resume_files"], stats["resume_bytes"]) == (1, 60)
    assert stats["copy_bytes"] == 140  # only what is still to be sent
    assert stats["stale_partials"] == {"old.bin.filesync.partial": 9}
    removed = copy_mod.remove_stale_partials(Endpoint("local", str(tmp_path / "dst")), "Show", None, stats["stale_partials"])
    assert removed == (1, 9)
    assert not (dst / "old.bin.filesync.partial").exists() and (dst / "E2.mkv.filesync.partial").exists()


def test_remove_stale_partials_on_phone_only_counts_confirmed_deletes(monkeypatch):
    deleted = []
    monkeypatch.setattr(copy_mod, "remove_remote", lambda adb, dev, path: deleted.append(path))
    monkeypatch.setattr(copy_mod, "remote_size", lambda adb, dev, path: 7 if path.endswith("stuck.partial") else None)
    dest = Endpoint("mtp", "/sdcard/Movies/", "S")
    result = copy_mod.remove_stale_partials(dest, "Binge", "adb", {"a.partial": 100, "stuck.partial": 50})
    assert result == (1, 100) and len(deleted) == 2
    assert copy_mod.remove_stale_partials(dest, "Binge", None, {"a.partial": 1}) == (0, 0)


# ---- continuing a half-copied file ----

def _phone_push_mocks(monkeypatch, partial_size):
    calls = []
    monkeypatch.setattr(copy_mod, "ensure_remote_parent", lambda *a: None)
    monkeypatch.setattr(copy_mod, "remote_size", lambda adb, dev, path: partial_size)
    monkeypatch.setattr(copy_mod, "truncate_remote", lambda adb, dev, path, size: calls.append(("truncate", size)) or True)
    monkeypatch.setattr(copy_mod, "push_from_offset", lambda adb, dev, local, remote, off: calls.append(("append", off)))
    monkeypatch.setattr(copy_mod, "push", lambda *a: calls.append(("push",)))
    monkeypatch.setattr(copy_mod, "remove_remote", lambda adb, dev, path: calls.append(("rm", path.endswith(".partial"))))
    monkeypatch.setattr(copy_mod, "rename_remote", lambda adb, dev, a, b: calls.append(("rename",)))
    monkeypatch.setattr(copy_mod, "_verify_remote_size", lambda *a: None)
    return calls


def test_push_continues_from_the_half_copied_file(monkeypatch, tmp_path):
    (tmp_path / "a.mkv").write_bytes(b"x")
    calls = _phone_push_mocks(monkeypatch, partial_size=5 * MIB + 10)
    resumed = copy_mod.copy_bytes(
        Endpoint("local", str(tmp_path)), Endpoint("mtp", "/sdcard/M/", "S"), "a.mkv", "adb", expected_size=100 * MIB
    )
    assert resumed == 5 * MIB
    assert calls == [("truncate", 5 * MIB), ("append", 5 * MIB), ("rename",)]


def test_push_starts_over_without_a_usable_partial(monkeypatch, tmp_path):
    (tmp_path / "a.mkv").write_bytes(b"x")
    calls = _phone_push_mocks(monkeypatch, partial_size=None)
    assert copy_mod.copy_bytes(
        Endpoint("local", str(tmp_path)), Endpoint("mtp", "/sdcard/M/", "S"), "a.mkv", "adb", expected_size=100 * MIB
    ) == 0
    assert calls == [("rm", True), ("push",), ("rename",)]


def test_complete_partial_is_only_renamed(monkeypatch, tmp_path):
    (tmp_path / "a.mkv").write_bytes(b"x")
    calls = _phone_push_mocks(monkeypatch, partial_size=100 * MIB)
    resumed = copy_mod.copy_bytes(
        Endpoint("local", str(tmp_path)), Endpoint("mtp", "/sdcard/M/", "S"), "a.mkv", "adb", expected_size=100 * MIB
    )
    assert resumed == 100 * MIB and calls == [("rename",)]


def test_failed_push_keeps_partial_for_pause_and_lost_phone_but_not_real_errors(monkeypatch, tmp_path):
    (tmp_path / "a.mkv").write_bytes(b"x")
    src, dst = Endpoint("local", str(tmp_path)), Endpoint("mtp", "/sdcard/M/", "S")

    def attempt(error):
        calls = _phone_push_mocks(monkeypatch, partial_size=None)

        def boom(*a):
            raise error

        monkeypatch.setattr(copy_mod, "push", boom)
        with pytest.raises(type(error)):
            copy_mod.copy_bytes(src, dst, "a.mkv", "adb", expected_size=10)
        return ("rm", True) in calls[1:]  # removed after the failed push (the first rm is the pre-clean)

    assert attempt(OSError("size mismatch after copy")) is True
    assert attempt(OSError("adb push failed: adb.exe: device offline")) is False
    assert attempt(KeyboardInterrupt()) is False
    control.pause()
    assert attempt(OSError("adb push failed: terminated")) is False


def test_pull_continues_the_local_half_copied_file(monkeypatch, tmp_path):
    dest_root = tmp_path / "dst"
    dest_root.mkdir()
    partial = dest_root / "m.mkv.filesync.partial"
    partial.write_bytes(b"x" * (3 * MIB + 5))
    seen = []

    def fake_pull_from(adb, dev, remote, local, offset):
        seen.append(offset)
        with open(local, "r+b") as handle:
            handle.truncate(offset)
        with open(local, "ab") as handle:
            handle.write(b"y" * (4 * MIB - offset))

    monkeypatch.setattr(copy_mod, "pull_from_offset", fake_pull_from)
    resumed = copy_mod.copy_bytes(
        Endpoint("mtp", "/sdcard/M/", "S"), Endpoint("local", str(dest_root)), "m.mkv", "adb", expected_size=4 * MIB
    )
    assert resumed == 3 * MIB and seen == [3 * MIB]
    assert (dest_root / "m.mkv").stat().st_size == 4 * MIB and not partial.exists()


# ---- the adb byte plumbing, against a fake adb executable ----

FAKE_ADB = """#!{python}
import os, shlex, sys
args = sys.argv[1:]
assert args[:2] == ["-s", "SER"], args
cmd, rest = args[2], args[3]
if cmd == "exec-in":      # cat >> PATH  (reads our stdin)
    path = shlex.split(rest)[-1]
    with open(path, "ab") as out:
        out.write(sys.stdin.buffer.read())
elif cmd == "exec-out":   # tail -c +N PATH
    parts = shlex.split(rest)
    start = int(parts[2][1:]) - 1
    with open(parts[3], "rb") as src:
        src.seek(start)
        sys.stdout.buffer.write(src.read())
else:
    sys.exit(3)
"""


@pytest.fixture
def fake_adb(tmp_path):
    if sys.platform == "win32":
        pytest.skip("the fake adb is a POSIX script; the transfer code is the same on Windows")
    path = tmp_path / "fake_adb"
    path.write_text(FAKE_ADB.format(python=sys.executable))
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return str(path)


def test_push_from_offset_appends_exactly_the_rest(tmp_path, fake_adb):
    data = os.urandom(3 * MIB + 123)
    local = tmp_path / "src.bin"
    local.write_bytes(data)
    remote = tmp_path / "phone file.bin.filesync.partial"  # a space in the name
    remote.write_bytes(data[: 2 * MIB])
    adb_mod.push_from_offset(fake_adb, "SER", str(local), str(remote), 2 * MIB)
    assert remote.read_bytes() == data


def test_pull_from_offset_appends_exactly_the_rest(tmp_path, fake_adb):
    data = os.urandom(3 * MIB + 7)
    remote = tmp_path / "phone.bin"
    remote.write_bytes(data)
    local = tmp_path / "pc.bin.filesync.partial"
    local.write_bytes(data[: MIB] + b"torn-tail-bytes")  # longer than the offset: must be cut back
    adb_mod.pull_from_offset(fake_adb, "SER", str(remote), str(local), MIB)
    assert local.read_bytes() == data


def test_failed_resume_transfer_reports_adbs_reason(tmp_path, fake_adb):
    local = tmp_path / "src.bin"
    local.write_bytes(b"x" * 10)
    with pytest.raises(adb_mod.AdbTransferError):
        adb_mod._run_transfer([fake_adb, "-s", "SER", "bogus", "x"])


# ---- pause and resume ----

def test_pause_control_toggles_and_kills_running_transfers():
    ctl = TransferControl()
    killed = []
    ctl.set_killer(lambda: killed.append(1))
    ctl.toggle()
    assert ctl.paused and killed == [1] and not ctl._resume.is_set()
    ctl.pause()  # already paused: nothing more to kill
    assert killed == [1]
    ctl.toggle()
    assert ctl.paused and ctl._resume.is_set()  # resume asked, workers still held until finish_resume
    ctl.finish_resume()
    assert not ctl.paused and not ctl._resume.is_set()
    ctl.request_resume()  # not paused: ignored
    assert not ctl._resume.is_set()


def test_p_key_toggles_pause_and_other_keys_do_nothing():
    ctl = TransferControl()
    listener = KeyListener(target=ctl)
    listener._handle("x")
    assert not ctl.paused
    listener._handle("P")
    assert ctl.paused


def test_key_listener_is_off_when_not_a_terminal(monkeypatch):
    monkeypatch.setattr(sys, "stdin", MagicMock(isatty=lambda: False))
    with KeyListener() as listener:
        assert listener._thread is None


def _make_files(tmp_path, names):
    src = tmp_path / "src"
    src.mkdir()
    for name in names:
        (src / name).write_bytes(b"x" * 10)
    return src


def test_files_are_copied_in_order_one_after_another(tmp_path):
    src = _make_files(tmp_path, ["E10.mkv", "E2.mkv", "E1.mkv", "E3.mkv"])
    order = []
    real = copy_mod._sync_one_file

    def spy(relpath, **kw):
        order.append(relpath)
        return real(relpath, **kw)

    copy_mod._sync_one_file = spy
    try:
        counts = copy_mod.sync_directories(
            Endpoint("local", str(src)), Endpoint("local", str(tmp_path / "dst")), None, None
        )
    finally:
        copy_mod._sync_one_file = real
    assert order == ["E1.mkv", "E2.mkv", "E3.mkv", "E10.mkv"]
    assert counts["copied"] == 4 and counts["failed"] == 0


def test_pause_waits_then_resumes_with_the_files_that_were_left(tmp_path, monkeypatch):
    src = _make_files(tmp_path, ["a.mkv", "b.mkv", "c.mkv", "d.mkv"])
    seen = []
    real = copy_mod._sync_one_file

    def pausing(relpath, **kw):
        seen.append(relpath)
        if relpath == "b.mkv" and seen.count("b.mkv") == 1:
            control.pause()  # the key press arrives while b is copying
            return copy_mod.FileOutcome("paused", relpath)
        return real(relpath, **kw)

    monkeypatch.setattr(copy_mod, "_sync_one_file", pausing)
    monkeypatch.setattr(copy_mod, "_wait_for_phones", lambda *a, **k: None)
    threading.Timer(0.3, control.request_resume).start()
    counts = copy_mod.sync_directories(
        Endpoint("local", str(src)), Endpoint("local", str(tmp_path / "dst")), None, None
    )
    assert seen == ["a.mkv", "b.mkv", "b.mkv", "c.mkv", "d.mkv"]  # b is retried first, then the rest in order
    assert counts["copied"] == 4 and counts["failed"] == 0 and not counts["stopped"]
    assert sorted(n for n in os.listdir(tmp_path / "dst") if n.endswith(".mkv")) == ["a.mkv", "b.mkv", "c.mkv", "d.mkv"]
    assert not control.paused


def test_ctrl_c_while_paused_stops_and_reports_it(tmp_path, monkeypatch):
    src = _make_files(tmp_path, ["a.mkv", "b.mkv"])
    real = copy_mod._sync_one_file

    def pausing(relpath, **kw):
        if relpath == "a.mkv":
            control.pause()
            return copy_mod.FileOutcome("paused", relpath)
        return real(relpath, **kw)

    def interrupted():
        raise KeyboardInterrupt()

    monkeypatch.setattr(copy_mod, "_sync_one_file", pausing)
    monkeypatch.setattr(control, "wait_for_resume", interrupted)
    counts = copy_mod.sync_directories(
        Endpoint("local", str(src)), Endpoint("local", str(tmp_path / "dst")), None, None
    )
    assert counts["stopped"] is True and counts["failed"] == 0


def test_waiting_for_the_phone_polls_until_it_is_back(capsys):
    answers = iter([set(), set(), {"SER"}])
    sleeps = []
    copy_mod._wait_for_phones(
        Endpoint("local", "/pc"), Endpoint("mtp", "/sdcard/", "SER"), "adb",
        online=lambda adb: next(answers), sleep=sleeps.append,
    )
    assert len(sleeps) == 2
    out = capsys.readouterr().out
    assert "Waiting for the phone" in out and "Phone is back" in out
    # nothing to wait for with only PCs, or when the phone is already there
    copy_mod._wait_for_phones(Endpoint("local", "/a"), Endpoint("local", "/b"), None, online=lambda a: set(), sleep=sleeps.append)
    assert len(sleeps) == 2


def test_dashboard_counts_resumed_bytes_and_shows_pause():
    from filesync import ui

    dash = ui.TransferDashboard(["a", "b"], total_bytes=300, copy_bytes=300, resumed_bytes=100)
    assert dash.copied_bytes == 100 and dash.remaining_bytes == 200
    dash.update_file("a", 200)
    dash.record_copy("a", 200, 2.0, transferred=100)  # 100 of it was sent in an earlier run
    assert dash.copied_bytes == 300 and dash.remaining_bytes == 0
    assert dash._window.bytes_per_second() == pytest.approx(50.0)  # speed from what was sent now
    assert "Paused" not in str(dash._render().renderables[-1])
    dash.set_paused(True)
    assert "Paused" in str(dash._render().renderables[-1])


def test_recap_mentions_half_copied_files_that_will_continue(capsys):
    from filesync import ui

    stats = {"files": 3, "bytes": 3 * 1024**3, "copy_files": 2, "copy_bytes": 1024**3, "already_files": 1,
             "already_bytes": 1024**3, "resume_files": 1, "resume_bytes": 512 * MIB}
    ui.recap(Endpoint("local", "/a"), Endpoint("mtp", "/b", "S"), stats=stats)
    out = " ".join(capsys.readouterr().out.split())
    assert "1 half-copied file · 512 MB already sent, will continue" in out


def test_push_falls_back_to_a_full_send_when_continuing_fails(monkeypatch, tmp_path):
    (tmp_path / "a.mkv").write_bytes(b"x")
    calls = _phone_push_mocks(monkeypatch, partial_size=5 * MIB)

    def broken_append(*a):
        raise adb_mod.AdbTransferError(1, ["adb", "-s", "S", "exec-in", "cat"], stderr="error: unknown command")

    monkeypatch.setattr(copy_mod, "push_from_offset", broken_append)
    resumed = copy_mod.copy_bytes(
        Endpoint("local", str(tmp_path)), Endpoint("mtp", "/sdcard/M/", "S"), "a.mkv", "adb", expected_size=100 * MIB
    )
    assert resumed == 0 and calls == [("truncate", 4 * MIB), ("rm", True), ("push",), ("rename",)]


def test_a_lost_phone_while_continuing_is_not_retried_as_a_full_send(monkeypatch, tmp_path):
    (tmp_path / "a.mkv").write_bytes(b"x")
    calls = _phone_push_mocks(monkeypatch, partial_size=5 * MIB)

    def gone(*a):
        raise adb_mod.AdbTransferError(1, ["adb", "-s", "S", "exec-in", "cat"], stderr="error: device offline")

    monkeypatch.setattr(copy_mod, "push_from_offset", gone)
    with pytest.raises(adb_mod.AdbTransferError):
        copy_mod.copy_bytes(
            Endpoint("local", str(tmp_path)), Endpoint("mtp", "/sdcard/M/", "S"), "a.mkv", "adb", expected_size=100 * MIB
        )
    assert ("push",) not in calls and ("rm", True) not in calls  # partial kept for the next resume


# ---- housekeeping ----

def test_logger_falls_back_when_the_log_folder_cannot_be_created(monkeypatch, tmp_path):
    import logging

    import FileSync

    blocker = tmp_path / "file-not-folder"
    blocker.write_text("x")
    from filesync import settings

    monkeypatch.setattr(settings, "LOG_DIR", str(blocker / "logs"))
    logging.getLogger("main").handlers.clear()
    try:
        logger = FileSync.get_logger()
        assert any(isinstance(h, logging.NullHandler) for h in logger.handlers)
        logger.info("still works")
    finally:
        logging.getLogger("main").handlers.clear()


def test_online_serials_reads_adb_and_survives_failures(monkeypatch):
    import subprocess

    out = "List of devices attached\nAAA\tdevice usb:1 model:Pixel\nBBB\toffline\nCCC\tunauthorized\n"
    monkeypatch.setattr(subprocess, "check_output", lambda *a, **k: out)
    assert adb_mod.online_serials("adb") == {"AAA"}

    def broken(*a, **k):
        raise subprocess.TimeoutExpired("adb", 15)

    monkeypatch.setattr(subprocess, "check_output", broken)
    assert adb_mod.online_serials("adb") == set()


def test_failing_to_restore_dates_is_logged_but_does_not_fail_the_copy(monkeypatch, tmp_path, caplog):
    import logging

    from filesync.manifest import FileRecord

    record = FileRecord(size=1, mtime=1, atime=1, birth=1, times_known=True)
    monkeypatch.setattr(copy_mod, "apply_times", lambda *a: (_ for _ in ()).throw(OSError("read-only")))
    writer = MagicMock()
    with caplog.at_level(logging.WARNING, logger="main"):
        copy_mod._record_on_dest(Endpoint("local", str(tmp_path)), "a.mkv", record, None, writer, MagicMock(), None)
    assert "Could not restore the original dates on a.mkv" in caplog.text
    writer.upsert.assert_called_once()  # still recorded in the manifest
