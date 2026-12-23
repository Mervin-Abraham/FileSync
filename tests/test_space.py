from types import SimpleNamespace

from filesync import space as space_mod
from filesync.space import check_dest_space, check_space, disk_space, parse_df_k

GB = 1024**3


def test_parse_df_k_android_line():
    out = "Filesystem     1K-blocks      Used Available Use% Mounted on\n/dev/fuse      235929600 228000000   6900000  98% /storage/emulated\n"
    assert parse_df_k(out) == (6900000 * 1024, 235929600 * 1024)


def test_parse_df_k_wrapped_filesystem_name():
    out = "Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/some/very/long/name\n   1000 400 600 40% /data\n"
    assert parse_df_k(out) == (600 * 1024, 1000 * 1024)


def test_parse_df_k_garbage_is_none():
    assert parse_df_k("") is None
    assert parse_df_k("df: /nope: No such file or directory") is None


def test_one_percent_reserve_boundary():
    total = 100 * GB  # reserve = 1 GB
    assert check_space(free=11 * GB, total=total, need=10 * GB).ok  # exactly 1% left
    short = check_space(free=11 * GB - 1, total=total, need=10 * GB)
    assert not short.ok and short.shortfall == 1
    assert check_space(free=5 * GB, total=total, need=10 * GB).shortfall == 6 * GB
    assert check_space(free=50 * GB, total=total, need=10 * GB).free_after == 40 * GB


def test_disk_space_local_uses_existing_parent(tmp_path):
    free, total = disk_space("local", str(tmp_path / "not" / "created" / "yet"), None, None)
    assert total > 0 and 0 <= free <= total


def test_disk_space_phone_runs_df(monkeypatch):
    seen = []

    def fake(adb, serial, args):
        seen.append(args)
        return SimpleNamespace(returncode=0, stdout="Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/fuse 1000 900 100 90% /x\n", stderr="")

    monkeypatch.setattr(space_mod, "run_shell", fake)
    assert disk_space("mtp", "/sdcard/Movies/", "SER", "adb") == (100 * 1024, 1000 * 1024)
    assert "df" in seen[0][2] and "/sdcard/Movies/" in seen[0][2]


def test_phone_and_pc_use_the_same_rule(monkeypatch, tmp_path):
    monkeypatch.setattr(space_mod, "disk_space", lambda *a, **k: (11 * GB, 100 * GB))
    for kind in ("mtp", "local"):
        assert check_dest_space(kind, str(tmp_path), "SER", "adb", 10 * GB).ok
        assert not check_dest_space(kind, str(tmp_path), "SER", "adb", 10 * GB + 1).ok


def test_unknown_space_returns_none(monkeypatch):
    monkeypatch.setattr(space_mod, "run_shell", lambda *a, **k: SimpleNamespace(returncode=1, stdout="", stderr="x"))
    assert check_dest_space("mtp", "/sdcard/", "SER", "adb", 5) is None
    assert check_dest_space("mtp", "/sdcard/", None, None, 5) is None
