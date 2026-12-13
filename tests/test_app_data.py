"""Explorer app data: merged structures, threat levels, barn geometry. Skips if not built."""
import json

import pytest

from conftest import ROOT

APP = ROOT / "viewer" / "data" / "app"
FIELDS = {"id", "level", "score", "county", "county_id", "group_id", "group_size", "pattern", "area_m2",
          "length_m", "width_m", "orientation_deg", "n1", "n3", "n10", "area3_m2", "nearest_m", "lat", "lon",
          "x_m", "y_m", "pct", "score_pct", "housing"}


@pytest.fixture(scope="module")
def app():
    if not (APP / "structures.geojson").exists():
        pytest.skip("SKIPPED: app data not built (run scripts/build_app_data.py)")
    load = lambda n: json.loads((APP / n).read_text(encoding="utf-8"))
    return {n: load(n) for n in ("structures.geojson", "walls.geojson", "roofs.geojson", "meta.json", "counties_analysed.json")}


def test_structures(app):
    props = [f["properties"] for f in app["structures.geojson"]["features"]]
    assert len(props) == app["meta.json"]["structures"]
    assert len({p["id"] for p in props}) == len(props)
    cuts = app["meta.json"]["level_cuts"]
    for p in props:
        assert set(p) == FIELDS
        assert "source" not in p and not p["id"].startswith(("g_", "m_"))
        want = next(l for l in ("Severe", "High", "Moderate", "Low") if p["score"] >= cuts[l])
        assert p["level"] == want and 0 <= p["score"] <= 100
        assert set(p["pct"]) == set(app["meta.json"]["weights"]) and all(0 <= v <= 1 for v in p["pct"].values())
        assert p["housing"] in ("poultry", "pig", "unclear")
    assert abs(sum(app["meta.json"]["weights"].values()) - 1) < 1e-9
    assert {o["disease"] for o in app["meta.json"]["outbreaks"]} == {"hpai", "nd", "csf", "asf"}


def test_geometry_matches_structures(app):
    ids = {f["properties"]["id"] for f in app["structures.geojson"]["features"]}
    assert {f["properties"]["id"] for f in app["walls.geojson"]["features"]} == ids
    roofs = app["roofs.geojson"]["features"]
    assert len(roofs) == 5 * len(ids)
    assert all(0 < f["properties"]["b"] < f["properties"]["h"] for f in roofs)


def test_county_counts(app):
    props = [f["properties"] for f in app["structures.geojson"]["features"]]
    for cid, c in app["counties_analysed.json"].items():
        assert c["count"] == sum(p["county_id"] == cid for p in props) == sum(c["levels"].values())
