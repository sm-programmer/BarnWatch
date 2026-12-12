import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))


@pytest.fixture(scope="session")
def fixture_viewer(tmp_path_factory):
    """Synthetic fixture candidates run through build_viewer_data into a temp viewer/data dir."""
    import build_viewer_data
    import make_fixtures

    base = make_fixtures.make(tmp_path_factory.mktemp("fixtures"))
    out = base / "viewer_data"
    build_viewer_data.main(["--work", str(base / "work"), "--outputs", str(base / "outputs"),
                            "--out", str(out), "--precision", str(base / "none.json")])
    return out


REAL = ROOT / "viewer" / "data"


def real_or_skip():
    if not (REAL / "restricted" / "candidates_google.geojson").exists():
        pytest.skip("SKIPPED: real viewer data files do not exist (run make viewer-data)")
    return REAL
