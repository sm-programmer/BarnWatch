"""Viewer data tests: schema, counts, privacy of public files. Fixtures always; real data if present."""
import csv
import json
import re

import pytest

from conftest import ROOT, real_or_skip

FIELDS = {"id", "source", "tier", "cluster_id", "area_m2", "width_m", "length_m", "aspect_ratio",
          "orientation_deg", "confidence", "lat", "lon", "x_m", "y_m"}


def load(d, src):
    return json.loads((d / "restricted" / f"candidates_{src}.geojson").read_text())["features"]


def check_all(d, summary_csv=None):
    summ = json.loads((d / "summary.json").read_text())
    for k in ("run_date", "config_sha256", "box_wgs84", "crs", "releases", "rule_summary", "sources",
              "precision", "evidence", "licences"):
        assert k in summ, k
    assert summ["evidence"] == {"cross_source_agreement": "NOT_RUN", "ibge_ppm_join": "NOT_RUN"}
    assert summ["precision"]["status"] in ("NOT_MEASURED", "MEASURED")
    b = summ["box_wgs84"]
    integ = json.loads((d / "INTEGRITY.json").read_text())
    for src in ("google", "microsoft"):
        feats = load(d, src)
        assert feats, src
        for f in feats:
            p = f["properties"]
            assert set(p) == FIELDS
            assert p["source"] == src and p["tier"] in ("A", "B", "other")
            assert re.fullmatch(r"[gm]_[0-9a-z]{10}", p["id"])
            assert (p["confidence"] is None) == (src == "microsoft")
            assert b["south"] - 0.001 <= p["lat"] <= b["north"] + 0.001
            assert b["west"] - 0.001 <= p["lon"] <= b["east"] + 0.001
            assert f["geometry"]["coordinates"]
        ids = [f["properties"]["id"] for f in feats]
        assert len(ids) == len(set(ids))
        s = summ["sources"][src]
        assert len(feats) == s["candidates"]
        groups = {f["properties"]["cluster_id"]: f["properties"]["tier"] for f in feats}
        for t in ("A", "B", "other"):
            assert sum(v == t for v in groups.values()) == s["groups_" + t]
        assert integ[src]["pass"] is True
    grid = json.loads((d / "public" / "grid.json").read_text())
    for c in grid["cells"]:
        for src in ("google", "microsoft"):
            e = c[src]
            if e["suppressed"]:
                assert e["n"] is None
            else:
                assert isinstance(e["n"], int) and e["n"] >= grid["suppress_below"]
    # No precise coordinates in public files: no candidate id or centroid appears there.
    text = "".join(p.read_text() for p in (d / "public").glob("*"))
    for src in ("google", "microsoft"):
        for f in load(d, src)[:50]:
            assert f["properties"]["id"] not in text
            assert f"{f['properties']['lat']:.6f}" not in text
    assert "x_m" not in text and "lat" not in text.replace("lat_", "")


def test_fixture_viewer_data(fixture_viewer):
    check_all(fixture_viewer)


def test_fixture_grid_sums_match_unsuppressed(fixture_viewer):
    grid = json.loads((fixture_viewer / "public" / "grid.json").read_text())
    for src in ("google", "microsoft"):
        shown = sum(c[src]["n"] or 0 for c in grid["cells"])
        assert shown <= len(load(fixture_viewer, src))


def test_real_viewer_data():
    d = real_or_skip()
    check_all(d)
    rows = {r["source"]: r for r in csv.DictReader(open(ROOT / "outputs" / "t3_source_summary.csv"))}
    summ = json.loads((d / "summary.json").read_text())
    for src in ("google", "microsoft"):
        assert summ["sources"][src]["candidates"] == int(rows[src]["candidates"])


def test_restricted_dir_is_gitignored():
    assert "viewer/data/restricted/" in (ROOT / ".gitignore").read_text()
