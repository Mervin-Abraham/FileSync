from filesync.tuner import copy_jobs_mode, probe_optimal_jobs


def test_copy_jobs_mode_auto_by_default():
    fixed, auto = copy_jobs_mode({})
    assert fixed is None
    assert auto is True


def test_copy_jobs_mode_explicit_auto():
    fixed, auto = copy_jobs_mode({"FILESYNC_JOBS": "auto"})
    assert fixed is None
    assert auto is True


def test_copy_jobs_mode_fixed_number():
    fixed, auto = copy_jobs_mode({"FILESYNC_JOBS": "6"})
    assert fixed == 6
    assert auto is False


def test_copy_jobs_mode_caps_and_invalid():
    fixed, auto = copy_jobs_mode({"FILESYNC_JOBS": "99"})
    assert fixed == 8
    assert auto is False

    fixed, auto = copy_jobs_mode({"FILESYNC_JOBS": "nope"})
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
    from filesync.copy import DEFAULT_COPY_JOBS

    jobs = probe_optimal_jobs(["a.txt", "b.txt"], lambda batch, j: (1, 1.0, 0))
    assert jobs == DEFAULT_COPY_JOBS
