"""Retrying a copy that did not finish."""

import FileSync
from filesync import jobs
from filesync.copy import Endpoint

CLEAN = {"copied": 3, "failed": 0, "stopped": False}
FAILED = {"copied": 1, "failed": 6, "stopped": False}


def _local_pair(tmp_path):
    return Endpoint("local", str(tmp_path / "src")), Endpoint("local", str(tmp_path / "dst"))


def test_needs_retry_for_failures_errors_and_stops():
    assert not jobs.needs_retry(CLEAN)
    assert jobs.needs_retry(FAILED)
    assert jobs.needs_retry({"failed": 0, "error": "boom"})
    assert jobs.needs_retry({"failed": 0, "stopped": True})


def test_failed_run_is_saved_and_a_clean_rerun_clears_it(tmp_path):
    src, dst = _local_pair(tmp_path)
    jobs.record_result(src, dst, "Binge", ["Skipped"], FAILED)
    job = jobs.load_job()
    assert job["failed"] == 6 and job["prefix"] == "Binge" and job["ignore"] == ["Skipped"]
    assert jobs.endpoints(job) == (src, dst)

    other = Endpoint("local", str(tmp_path / "other"))
    jobs.record_result(other, dst, "x", [], CLEAN)  # a different copy finishing keeps it
    assert jobs.load_job() is not None
    jobs.record_result(src, dst, "Binge", ["Skipped"], CLEAN)  # same copy finishing clears it
    assert jobs.load_job() is None


def test_newer_failure_replaces_older_and_bad_state_is_ignored(tmp_path):
    src, dst = _local_pair(tmp_path)
    jobs.record_result(src, dst, "A", [], FAILED)
    jobs.record_result(src, dst, "B", [], {"failed": 2})
    assert jobs.load_job()["prefix"] == "B"
    from filesync.state import remember

    remember(jobs.KEY, "{not json")
    assert jobs.load_job() is None
    remember(jobs.KEY, '{"source": {"kind": "ftp", "path": "x"}, "dest": {}}')
    assert jobs.load_job() is None


def test_retry_label_wording():
    assert jobs.retry_label(6) == "Retry the 6 failed files"
    assert jobs.retry_label(1) == "Retry the 1 failed file"
    assert jobs.retry_label(0, stopped=True) == "Resume the copy"


def test_prompt_next_offers_retry_only_when_asked():
    assert FileSync.prompt_next(ask=lambda _p: "1", retry="Retry the 6 failed files") == "retry"
    assert FileSync.prompt_next(ask=lambda _p: "2", retry="Retry") == "again"
    assert FileSync.prompt_next(ask=lambda _p: "3", retry="Retry") == "quit"
    assert FileSync.prompt_next(ask=lambda _p: "1") == "again"  # unchanged without a failure


def test_prompt_resume_choices(tmp_path, capsys):
    src, dst = _local_pair(tmp_path)
    jobs.record_result(src, dst, "Binge", [], FAILED)
    job = jobs.load_job()
    answers = {"1": "retry", "2": "new", "3": "forget"}
    for key, expected in answers.items():
        assert FileSync.prompt_resume(job, ask=lambda _p, k=key: k) == expected
    out = capsys.readouterr().out
    assert "did not finish" in out and "Retry the 6 failed files" in out and "Binge" in out


def test_resume_job_reuses_connected_phone_or_the_only_one():
    job = {
        "source": {"kind": "local", "path": "/pc/Binge", "device": None},
        "dest": {"kind": "mtp", "path": "/sdcard/Movies/", "device": "OLD"},
        "prefix": "Binge",
        "ignore": ["Skip"],
    }
    listing = lambda serials: (lambda adb: "List of devices attached\n" + "".join(f"{s}\tdevice\n" for s in serials))
    source, dest, adb, ignore, prefix = FileSync.resume_job(job, lambda: "adb", listing(["NEW"]))
    assert (dest.device, adb, ignore, prefix) == ("NEW", "adb", ["Skip"], "Binge")
    assert FileSync.resume_job(job, lambda: "adb", listing(["OLD", "NEW"]))[1].device == "OLD"
    assert FileSync.resume_job(job, lambda: "adb", listing(["A", "B"])) is None  # can't guess which
    assert FileSync.resume_job(job, lambda: "adb", listing([])) is None  # not connected
    assert FileSync.resume_job(job, lambda: None, listing(["NEW"])) is None


def _drive_main(monkeypatch, tmp_path, *, prompts, outcomes):
    """Run main() with scripted prompts; ``outcomes`` are the counts each run_once returns."""
    src, dst = _local_pair(tmp_path)
    runs = []

    def fake_run_once(source, dest, adb, dest_prefix="", ignore_prefixes=(), planned=None):
        runs.append((source, dest, dest_prefix, list(ignore_prefixes)))
        return dict(outcomes.pop(0))

    answers = iter(prompts)
    monkeypatch.setattr(FileSync, "load_env_file", lambda: None)
    monkeypatch.setattr(FileSync, "_prompt_endpoint", lambda label, **kw: (src if label == "source" else dst, None))
    monkeypatch.setattr(FileSync, "prompt_ignore_mode", lambda: "all")
    monkeypatch.setattr(FileSync, "prompt_dest_folder", lambda dest, prefix, adb: prefix)
    monkeypatch.setattr(FileSync, "source_job_stats", lambda *a, **k: {"copy_bytes": 0, "copy_files": 3})
    monkeypatch.setattr(FileSync, "confirm_copy", lambda *a, **k: "start")
    monkeypatch.setattr(FileSync, "run_once", fake_run_once)
    monkeypatch.setattr(FileSync, "prompt_next", lambda ask=None, retry=None: next(answers) if retry is None else next(answers))
    monkeypatch.setattr(FileSync, "prompt_resume", lambda job, ask=None: next(answers))
    return src, dst, runs


def test_summary_offers_retry_and_retry_reruns_the_same_copy(monkeypatch, tmp_path):
    offered = []
    src, dst, runs = _drive_main(
        monkeypatch, tmp_path, prompts=["retry", "quit"], outcomes=[FAILED, CLEAN]
    )
    monkeypatch.setattr(
        FileSync, "prompt_next", lambda ask=None, retry=None: offered.append(retry) or ("retry" if retry else "quit")
    )
    FileSync.main()
    assert len(runs) == 2 and runs[0] == runs[1]  # same source, dest, folder, skips
    assert offered[0] == "Retry the 6 failed files" and offered[1] is None
    assert jobs.load_job() is None  # finished cleanly the second time


def test_fresh_run_offers_to_retry_last_failed_copy(monkeypatch, tmp_path):
    src, dst = _local_pair(tmp_path)
    jobs.record_result(src, dst, "Binge", ["Skip"], FAILED)
    _s, _d, runs = _drive_main(monkeypatch, tmp_path, prompts=["retry", "quit"], outcomes=[CLEAN])
    FileSync.main()
    assert runs == [(src, dst, "Binge", ["Skip"])]  # no source/dest questions were asked
    assert jobs.load_job() is None


def test_fresh_run_new_keeps_and_forget_clears_the_saved_copy(monkeypatch, tmp_path):
    src, dst = _local_pair(tmp_path)
    jobs.record_result(src, dst, "Binge", [], FAILED)
    _drive_main(monkeypatch, tmp_path, prompts=["new", "quit"], outcomes=[CLEAN])
    FileSync.main()
    assert jobs.load_job() is not None  # an unrelated clean copy does not clear it
    _drive_main(monkeypatch, tmp_path, prompts=["forget", "quit"], outcomes=[CLEAN])
    FileSync.main()
    assert jobs.load_job() is None


def _flow(monkeypatch, *, modes, endpoints, ignore_results=None, reuse=None):
    """Script the skip and destination questions; return the calls made."""
    calls = {"ignore_initial": [], "endpoint": 0}
    modes, endpoints = iter(modes), iter(endpoints)
    ignore_results = iter(ignore_results or [])
    monkeypatch.setattr(FileSync, "prompt_ignore_mode", lambda: next(modes))

    def fake_ignore(source, adb, ask=None, initial=None):
        calls["ignore_initial"].append(list(initial or []))
        return next(ignore_results)

    def fake_endpoint(label, allow_back=False, start_mtp="/"):
        calls["endpoint"] += 1
        return next(endpoints)

    monkeypatch.setattr(FileSync, "prompt_ignore_folders", fake_ignore)
    monkeypatch.setattr(FileSync, "_prompt_endpoint", fake_endpoint)
    if reuse:
        replies = iter(reuse)
        monkeypatch.setattr(FileSync, "prompt_reuse_dest", lambda last: next(replies))
    return calls


def test_no_phone_for_destination_keeps_source_and_skips(monkeypatch, tmp_path, capsys):
    src, dst = _local_pair(tmp_path)
    nothing = (Endpoint("mtp", ""), "adb")  # "No devices found" gives an empty endpoint
    calls = _flow(
        monkeypatch,
        modes=["ignore"],
        ignore_results=[["Resident", "big.mkv"]],
        endpoints=[nothing, (dst, None)],  # first try fails, second works
    )
    picked = FileSync.choose_skips_and_destination(src, None, None, None, "/")
    assert picked == (["Resident", "big.mkv"], dst, None)
    assert calls["endpoint"] == 2 and len(calls["ignore_initial"]) == 1  # skips were not asked again
    assert "skipped items are kept" in capsys.readouterr().out


def test_back_from_destination_returns_to_skips_with_earlier_picks(monkeypatch, tmp_path):
    src, dst = _local_pair(tmp_path)
    calls = _flow(
        monkeypatch,
        modes=["ignore", "ignore"],
        ignore_results=[["A"], ["A", "B"]],
        endpoints=[(None, None), (dst, None)],  # Back at destination, then a real one
    )
    picked = FileSync.choose_skips_and_destination(src, None, None, None, "/")
    assert picked == (["A", "B"], dst, None)
    assert calls["ignore_initial"] == [[], ["A"]]  # the second visit starts from the earlier skips


def test_back_from_the_skip_question_goes_to_source(monkeypatch, tmp_path):
    src, _ = _local_pair(tmp_path)
    _flow(monkeypatch, modes=["back"], endpoints=[])
    assert FileSync.choose_skips_and_destination(src, None, None, None, "/") is None


def test_same_as_last_destination_is_still_offered_first(monkeypatch, tmp_path):
    src, dst = _local_pair(tmp_path)
    _flow(monkeypatch, modes=["all"], endpoints=[], reuse=["same"])
    assert FileSync.choose_skips_and_destination(src, None, dst, "adb", "/") == ([], dst, "adb")


def test_start_of_a_copy_removes_old_partials_and_says_so(monkeypatch, tmp_path, capsys):
    _s, _d, runs = _drive_main(monkeypatch, tmp_path, prompts=["quit"], outcomes=[CLEAN])
    monkeypatch.setattr(FileSync, "source_job_stats", lambda *a, **k: {"copy_bytes": 0, "copy_files": 3, "stale_partials": {"x": 1}})
    monkeypatch.setattr(FileSync, "remove_stale_partials", lambda dest, prefix, adb, stale: (6, 6 * 1024**3))
    FileSync.main()
    out = " ".join(capsys.readouterr().out.split())
    assert "Removed 6 unusable half-copied files (6.0 GB)" in out and "Finished files are kept" in out
    assert len(runs) == 1
