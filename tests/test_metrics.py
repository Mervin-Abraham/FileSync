from filesync.metrics import TransferMetrics, render_file_progress_bar, render_sparkline


def test_render_sparkline_empty():
    assert render_sparkline([], width=8) == "        "


def test_render_sparkline_flat():
    assert render_sparkline([5.0, 5.0, 5.0], width=3) == "███"


def test_render_sparkline_rises():
    line = render_sparkline([1.0, 2.0, 3.0, 4.0], width=4)
    assert len(line) == 4
    assert line[0] <= line[-1]


def test_render_file_progress_bar_shows_done_active_and_pending():
    bar = render_file_progress_bar(8, 10, active=1, width=10)
    assert bar.count("█") == 8
    assert bar.count("▓") == 1
    assert bar.count("░") == 1
    assert len(bar) == 10


def test_render_file_progress_bar_empty_job():
    assert render_file_progress_bar(0, 0, width=8) == "░░░░░░░░"


def test_render_file_progress_bar_complete():
    assert render_file_progress_bar(10, 10, width=8) == "████████"


def test_transfer_metrics_tracks_overall_speed_and_files_left():
    metrics = TransferMetrics(spark_width=5)
    metrics.start()
    metrics.record(copied_bytes=1000, files_done=1, total_files=10, transfer_bps=5000.0)
    metrics.record(copied_bytes=3000, files_done=3, total_files=10, transfer_bps=4000.0)
    assert metrics.overall_bps() > 0
    assert len(metrics.speed_sparkline()) == 5
    bar = render_file_progress_bar(3, 10, width=5)
    assert bar.startswith("█")
    assert "░" in bar
