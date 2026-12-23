import pytest

from filesync import settings


@pytest.fixture(autouse=True)
def _isolated_settings(tmp_path, monkeypatch):
    """Tests never read or write the real state file, and ignore a developer's localsettings.py."""
    monkeypatch.setattr(settings, "STATE_FILE", str(tmp_path / "state.json"))
    monkeypatch.setattr(settings, "ADB_PATH", "")
    monkeypatch.setattr(settings, "WSL_ADB_GLOB", "")
    monkeypatch.setattr(settings, "COPY_JOBS", "auto")
