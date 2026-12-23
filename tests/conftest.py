import pytest


@pytest.fixture(autouse=True)
def _isolated_state_file(tmp_path, monkeypatch):
    """Never let a test read or write the real .filesync-state.json."""
    monkeypatch.setenv("FILESYNC_STATE_FILE", str(tmp_path / "state.json"))
