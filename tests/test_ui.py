from filesync.metrics import render_file_progress_bar
from filesync.copy import Endpoint
from filesync import ui


def test_format_endpoint_local():
    assert ui.format_endpoint(Endpoint("local", r"D:\backup")) == r"This PC  D:\backup"


def test_format_endpoint_phone():
    endpoint = Endpoint("mtp", "/sdcard/DCIM/", device="ABC123")
    assert ui.format_endpoint(endpoint) == "Phone ABC123  /sdcard/DCIM/"


def test_summary_and_recap_do_not_crash():
    ui.header("FileSync", "test")
    ui.menu("Select source", [("1", "Phone (ADB)"), ("2", "This PC")])
    ui.recap(Endpoint("local", r"C:\src"), Endpoint("mtp", "/sdcard/", device="X"))
    ui.summary({"copied": 2, "skipped": 1, "failed": 0})
    ui.summary({"copied": 0, "skipped": 0, "failed": 3})
    ui.folder_listing("/sdcard/", ["DCIM", "Download"], 4)
    ui.ignore_listing("/sdcard/", ["DCIM", "Android"], {"Android"}, at_root=True)
    ui.folder_listing("/sdcard/DCIM/", ["Camera"], 12)
    ui.summary({"copied": 1, "skipped": 0, "failed": 0, "copied_bytes": 2487219, "skipped_bytes": 0})
    ui.skip_folder_action("DCIM", False)
    ui.skip_folder_action("Android", True)
    ui.summary({"copied": 1, "skipped": 0, "failed": 2, "error": "disk full", "stopped": False})
    ui.summary({"copied": 4, "skipped": 1, "failed": 0, "stopped": True, "copied_bytes": 100})
    ui.recap(Endpoint("local", r"C:\src"), Endpoint("local", r"D:\dst"), ignored=["Android"])
    ui.recap(
        Endpoint("local", r"C:\src"),
        Endpoint("local", r"D:\dst"),
        ignored=["Android"],
        stats={"files": 3628, "bytes": 2487219 * 100, "ignored": 12, "copy_files": 1443, "copy_bytes": 1000, "already_files": 2185, "already_bytes": 5000},
    )


def test_transfer_dashboard_remaining_and_last_five():
    paths = [f"f{i}.bin" for i in range(7)]
    dash = ui.TransferDashboard(paths, total_bytes=7000, copy_bytes=6000)
    with dash:
        dash.record_copy("f0.bin", 1000, 0.1)
        dash.record_skip()
        for index in range(2, 7):
            dash.record_copy(f"f{index}.bin", 1000, 0.1)
    assert dash.remaining_bytes == 0
    assert dash.copied_bytes == 6000
    assert dash.files_remaining == 0
    assert len(dash._log) == 5
    names = [row[0] for row in dash._log]
    assert names == ["f2.bin", "f3.bin", "f4.bin", "f5.bin", "f6.bin"]
    assert "f0.bin" not in names
    assert dash._window.bytes_per_second() > 0
    assert dash._metrics.overall_bps() > 0
    assert len(dash._metrics.speed_sparkline()) == 20


def test_transfer_dashboard_files_progress_bar_and_active():
    dash = ui.TransferDashboard(["a.bin", "b.bin", "c.bin", "d.bin"], total_bytes=4000, copy_bytes=4000)
    with dash:
        dash.update_file("a.bin", 1000)
        dash.update_file("b.bin", 1000)
        assert len(dash._active) == 2
        bar = render_file_progress_bar(dash.done_files, dash.total_files, active=len(dash._active), width=20)
        assert "▓" in bar
        assert "░" in bar
        dash.record_copy("a.bin", 1000, 0.2)
        dash.record_copy("b.bin", 1000, 0.2)
    assert dash.files_remaining == 2
    done_bar = render_file_progress_bar(dash.done_files, dash.total_files, width=20)
    assert done_bar.count("█") == 10


def test_transfer_dashboard_active_table_lists_all_workers():
    dash = ui.TransferDashboard(["a.bin", "b.bin", "c.bin"], total_bytes=3000, copy_bytes=3000)
    dash.update_file("b.bin", 500)
    dash.update_file("a.bin", 1000)
    dash.update_file("c.bin", 1500)
    rendered = dash._render()
    assert dash._active == {"a.bin": 1000, "b.bin": 500, "c.bin": 1500}
    assert rendered is not None


def test_transfer_dashboard_files_remaining_after_partial_run():
    dash = ui.TransferDashboard(["a.bin", "b.bin", "c.bin"], total_bytes=3000, copy_bytes=3000)
    with dash:
        dash.record_copy("a.bin", 1000, 0.2)
    assert dash.files_remaining == 2


def test_transfer_dashboard_skip_does_not_change_copy_remaining():
    dash = ui.TransferDashboard(["a.bin", "b.bin"], total_bytes=2000, copy_bytes=1000)
    with dash:
        dash.record_skip()
        assert dash.remaining_bytes == 1000
        dash.record_copy("b.bin", 1000, 0.5)
        assert dash.remaining_bytes == 0


def test_transfer_dashboard_counts_inflight_bytes_for_single_large_file():
    dash = ui.TransferDashboard(["big.mkv"], total_bytes=1000, copy_bytes=1000)
    with dash:
        dash.update_file("big.mkv", 1000)
        dash.update_progress("big.mkv", 400)
        assert dash._inflight == {"big.mkv": 400}
        assert dash._metrics.overall_bps() >= 0
        dash.update_progress("big.mkv", 5000)  # never exceeds file size
        assert dash._inflight["big.mkv"] == 1000
        dash.record_copy("big.mkv", 1000, 1.0)
    assert dash._inflight == {}
    assert dash.copied_bytes == 1000
    assert dash.remaining_bytes == 0


def test_transfer_dashboard_ignores_progress_for_unknown_file():
    dash = ui.TransferDashboard(["a.bin"], total_bytes=10, copy_bytes=10)
    dash.update_progress("a.bin", 5)
    assert dash._inflight == {}


def test_transfer_dashboard_clear_active_does_not_count_file_done():
    dash = ui.TransferDashboard(["a.bin", "b.bin"], total_bytes=2000, copy_bytes=2000)
    with dash:
        dash.update_file("a.bin", 1000)
        dash.update_progress("a.bin", 300)
        dash.clear_active("a.bin")
    assert dash._active == {}
    assert dash._inflight == {}
    assert dash.done_files == 0


def test_file_list_sorts_largest_first_and_caps(capsys):
    files = [(f"f{i:02d}.bin", i * 1000) for i in range(1, 21)]
    ui.folder_listing("/x/", [], 20, files=files)
    out = capsys.readouterr().out
    assert "20 files here" in out
    assert out.index("f20.bin") < out.index("f19.bin") < out.index("f18.bin")
    assert "f05.bin" not in out  # beyond the 15 listed
    assert "and 5 more" in out


def test_folder_listing_shows_file_sizes_and_falls_back_to_count(capsys):
    ui.folder_listing("/x/", ["A"], 2, files=[("big.mkv", 5 * 1024**3), ("s.txt", 10)])
    out = capsys.readouterr().out
    assert "big.mkv" in out and "5.0 GB" in out
    ui.folder_listing("/x/", ["A"], 7)
    assert "7 files here" in capsys.readouterr().out


def test_space_summary_texts():
    from filesync.space import check_space

    GB = 1024**3
    assert ui.space_summary(None) == ("", True)
    text, ok = ui.space_summary(None, unknown=True)
    assert ok is None and "not checked" in text
    text, ok = ui.space_summary(check_space(50 * GB, 100 * GB, 10 * GB))
    assert ok is True and "40 GB left after copy" in text
    text, ok = ui.space_summary(check_space(5 * GB, 100 * GB, 10 * GB))
    assert ok is False and "6.0 GB too much" in text and "1.0 GB (1%)" in text


def test_file_list_shows_long_names_in_full_on_a_wide_terminal(capsys, monkeypatch):
    name = "The Mandalorian and Grogu 2026 IMAX 2160p UHD BDRip HEVC 10bit DV HDR TrueHD.7.1 Atmos MUSHR00M.mkv"
    monkeypatch.setattr(ui._CONSOLE, "width", 190)
    ui.folder_listing("/x/", [], 2, files=[(name, 26550095138), ("short.mkv", 29398729099)])
    out = capsys.readouterr().out
    assert name in out and "…" not in out
    assert "25 GB" in out and "27 GB" in out


def test_names_over_100_characters_are_trimmed_and_keep_their_ending(capsys, monkeypatch):
    monkeypatch.setattr(ui._CONSOLE, "width", 250)
    long_name = "A" * 130 + ".mkv"
    exactly_100 = "B" * 96 + ".mkv"
    ui.folder_listing("/x/", [], 2, files=[(long_name, 2048), (exactly_100, 1024)])
    out = capsys.readouterr().out
    shown = [line.split()[0] for line in out.splitlines() if ".mkv" in line]
    assert all(len(name) <= 100 for name in shown)
    assert any("…" in name and name.endswith(".mkv") for name in shown)
    assert exactly_100 in out  # 100 characters is not trimmed


def test_list_is_a_borderless_table_with_size_next_to_the_name(capsys, monkeypatch):
    monkeypatch.setattr(ui._CONSOLE, "width", 120)
    ui.ignore_listing(
        "/x", ["Short", "A much longer folder name"], {"Short"}, at_root=True,
        dir_sizes={"Short": 5 * 1024**3, "A much longer folder name": 700 * 1024**2},
        files=[("movie.mkv", 3 * 1024**3), ("a.txt", 20)], skipped_files={"a.txt"},
    )
    out = capsys.readouterr().out
    assert not any(ch in out for ch in "│┃─╭╮╰╯┌┐└┘|+")
    rows = {line.split(")")[0].strip(): line for line in out.splitlines() if ")" in line}
    assert "Short/" in rows["1"] and "5.0 GB" in rows["1"] and "[won't copy]" in rows["1"]
    assert "movie.mkv" in rows["3"] and "3.0 GB" in rows["3"]
    assert "a.txt" in rows["4"] and "[won't copy]" in rows["4"]
    # sizes line up in one column: they end at the same position on every row
    ends = {len(rows[k].split("[")[0].rstrip()) for k in ("1", "2", "3", "4")}
    assert len(ends) == 1


def test_square_brackets_in_names_are_shown_literally(capsys, monkeypatch):
    monkeypatch.setattr(ui._CONSOLE, "width", 120)
    ui.folder_listing("/x/[raw]", ["[YTS] Show"], 1, files=[("[TGx] Movie (2020) [1080p].mkv", 2048)])
    out = capsys.readouterr().out
    assert "[YTS] Show/" in out and "[TGx] Movie (2020) [1080p].mkv" in out and "/x/[raw]" in out


def test_narrow_terminal_keeps_numbers_sizes_and_tags_and_shortens_only_names(capsys, monkeypatch):
    monkeypatch.setattr(ui._CONSOLE, "width", 80)
    long_dir = "Avatar.Fire.And.Ash.2025.2160p.AMZN.WEB-DL.DV.HDR10+.DDP5.1.Atmos.H265.MP4-BEN.THE.MEN"
    long_file = "The Mandalorian and Grogu 2026 IMAX 2160p UHD BDRip HEVC 10bit DV HDR TrueHD.7.1 Atmos MUSHR00M.mkv"
    ui.ignore_listing(
        "/x", [long_dir], {long_dir}, at_root=True, dir_sizes={long_dir: 36 * 1024**3},
        files=[(long_file, 25 * 1024**3)], skipped_files={long_file},
    )
    out = capsys.readouterr().out
    rows = [line for line in out.splitlines() if line.strip().startswith(("1)", "2)"))]
    assert len(rows) == 2
    for number, row in zip(("1)", "2)"), rows):
        assert number in row and "[won't copy]" in row and "…" in row
        assert max(len(line) for line in out.splitlines()) <= 80
    assert "36 GB" in rows[0] and "25 GB" in rows[1] and rows[1].rstrip().endswith("[won't copy]")
