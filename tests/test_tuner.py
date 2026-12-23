from filesync import settings
from filesync.tuner import copy_jobs_mode, probe_optimal_jobs


def test_copy_jobs_mode_auto_by_default():
    fixed, auto = copy_jobs_mode()
    assert fixed is None
    assert auto is True


def test_copy_jobs_mode_explicit_auto():
    fixed, auto = copy_jobs_mode("auto")
    assert fixed is None
    assert auto is True


def test_copy_jobs_mode_fixed_number():
    fixed, auto = copy_jobs_mode("6")
    assert fixed == 6
    assert auto is False


def test_copy_jobs_mode_caps_and_invalid():
    fixed, auto = copy_jobs_mode("99")
    assert fixed == 8
    assert auto is False

    fixed, auto = copy_jobs_mode("nope")
    assert fixed is None
    assert auto is True


def test_probe_optimal_jobs_picks_fastest():
    calls: list[tuple[int, int]] = []

    def benchmark(batch, jobs):
        calls.append((len(batch), jobs))
        if jobs == 6:
            return len(batch) * 1000, 1.0, 0
        return len(batch) * 100, 1.0, 0

    relpaths = [f"f{i}.txt" for i in range(40)]
    jobs = probe_optimal_jobs(relpaths, benchmark)
    assert jobs == 6
    assert len(calls) == 4


def test_probe_optimal_jobs_short_list_uses_default():

    jobs = probe_optimal_jobs(["a.txt", "b.txt"], lambda batch, j: (1, 1.0, 0))
    assert jobs == settings.DEFAULT_COPY_JOBS


def test_should_probe_only_for_many_small_files():
    from filesync.tuner import should_probe

    assert should_probe(settings.MIN_FILES_TO_PROBE, settings.MIN_FILES_TO_PROBE * 1000)
    assert not should_probe(settings.MIN_FILES_TO_PROBE - 1, 1000)
    # 28 files of ~5 GB each: probing would copy ~130 GB with nothing on screen
    assert not should_probe(28, 28 * 5 * 1024**3)
    assert not should_probe(100, 100 * (settings.PROBE_MAX_AVG_BYTES + 1))
    assert should_probe(100, 0)  # unknown size: keep the old behaviour


def test_copy_jobs_mode_reads_the_copy_jobs_setting(monkeypatch):
    monkeypatch.setattr(settings, "COPY_JOBS", 1)
    assert copy_jobs_mode() == (1, False)
    monkeypatch.setattr(settings, "COPY_JOBS", "3")
    assert copy_jobs_mode() == (3, False)
    monkeypatch.setattr(settings, "MAX_COPY_JOBS", 2)
    assert copy_jobs_mode("9") == (2, False)
