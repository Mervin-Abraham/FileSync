import os
import sys
import types

from filesync.state import load_state, recall, recall_pc_dir, remember, state_path


def test_remember_and_recall_roundtrip(tmp_path):
    f = str(tmp_path / "s.json")
    remember("pc_source", "/a/b", f)
    remember("phone_source", "/sdcard/Movies/", f)
    remember("pc_source", "/c", f)
    assert recall("pc_source", f) == "/c"
    assert recall("phone_source", f) == "/sdcard/Movies/"
    assert recall("nope", f) is None


def test_state_file_location_and_bad_files(tmp_path, monkeypatch):
    assert state_path() == str(tmp_path / "state.json")  # from the conftest fixture
    bad = tmp_path / "bad.json"
    bad.write_text("{not json", encoding="utf-8")
    assert load_state(str(bad)) == {}
    bad.write_text("[1, 2]", encoding="utf-8")
    assert load_state(str(bad)) == {}


def test_remember_survives_unwritable_location(tmp_path):
    remember("pc_source", "/x", str(tmp_path / "missing_dir" / "s.json"))  # must not raise


def test_recall_pc_dir_walks_up_to_existing_folder(tmp_path):
    f = str(tmp_path / "s.json")
    keep = tmp_path / "keep"
    keep.mkdir()
    remember("pc_source", str(keep / "deleted" / "deeper"), f)
    assert recall_pc_dir("source", f) == str(keep)
    assert recall_pc_dir("destination", f) == os.path.expanduser("~")  # nothing saved yet: home, not cwd


def test_picker_opens_at_remembered_folder_and_saves_pick(tmp_path, monkeypatch):
    import FileSync

    start = tmp_path / "Downloads"
    start.mkdir()
    picked = tmp_path / "Downloads" / "Binge"
    picked.mkdir()
    remember("pc_source", str(start))
    seen = {}

    def browse(title, initialdir=None):
        seen["initialdir"] = initialdir
        return str(picked)

    assert FileSync.prompt_local_directory("source", ask=lambda _p: "1", browse=browse) == str(picked)
    assert seen["initialdir"] == str(start)
    assert recall("pc_source") == str(picked)
    # next run opens where the last pick was
    seen.clear()
    FileSync.prompt_local_directory("source", ask=lambda _p: "1", browse=browse)
    assert seen["initialdir"] == str(picked)


def test_source_and_destination_are_remembered_separately(tmp_path):
    import FileSync

    a, b = tmp_path / "a", tmp_path / "b"
    a.mkdir()
    b.mkdir()
    FileSync.prompt_local_directory("source", ask=lambda _p: "1", browse=lambda t, initialdir=None: str(a))
    FileSync.prompt_local_directory("destination", ask=lambda _p: "1", browse=lambda t, initialdir=None: str(b))
    assert recall("pc_source") == str(a)
    assert recall("pc_destination") == str(b)


def test_typed_path_is_remembered(tmp_path):
    import FileSync

    typed = tmp_path / "typed"
    typed.mkdir()
    answers = iter(["2", str(typed)])
    assert FileSync.prompt_local_directory("source", ask=lambda _p: next(answers)) == str(typed)
    assert recall("pc_source") == str(typed)


def test_cancelled_picker_does_not_overwrite_memory(tmp_path):
    import FileSync

    remember("pc_source", str(tmp_path))
    answers = iter(["1", "b"])
    result = FileSync.prompt_local_directory(
        "source", ask=lambda _p: next(answers), browse=lambda t, initialdir=None: ""
    )
    assert result is None
    assert recall("pc_source") == str(tmp_path)


def test_select_local_directory_passes_initialdir_to_tk(monkeypatch, tmp_path):
    import FileSync

    seen = {}

    class FakeTk:
        def withdraw(self):
            pass

        def destroy(self):
            pass

    fake = types.ModuleType("tkinter")
    fake.Tk = FakeTk
    fake.filedialog = types.SimpleNamespace(
        askdirectory=lambda **kw: seen.update(kw) or str(tmp_path)
    )
    monkeypatch.setitem(sys.modules, "tkinter", fake)
    assert FileSync.select_local_directory("Pick", initialdir=str(tmp_path)) == str(tmp_path)
    assert seen["initialdir"] == str(tmp_path) and seen["title"] == "Pick"
