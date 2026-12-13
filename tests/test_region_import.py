"""County importer on synthetic footprints: no network, no key."""
import json

import numpy as np
import pytest
import shapely
from pyproj import Transformer
from shapely.geometry import box, mapping

from farmfinder import region_import as ri

LON0, LAT0 = 36.80, -1.20  # Kenya, UTM 37S


def _shed(t, x, y, length=100.0, width=14.0):
    return shapely.transform(box(x, y, x + length, y + width), lambda xy: np.column_stack(t.transform(xy[:, 0], xy[:, 1])))


@pytest.fixture()
def region(tmp_path, monkeypatch):
    monkeypatch.setattr(ri, "REGIONS", tmp_path / "regions")
    monkeypatch.setattr(ri, "RAW", tmp_path / "raw")
    crs = ri.utm_crs(LON0, LAT0)
    fwd = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    inv = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    x0, y0 = fwd.transform(LON0, LAT0)
    sheds = [_shed(inv, x0 + i * 40, y0) for i in range(4)]                 # one row of 4 sheds
    sheds += [_shed(inv, x0 + 3000, y0 + 2000), _shed(inv, x0 + 6000, y0 - 1500, 70, 11)]
    houses = [_shed(inv, x0 + 8000 + i * 15, y0 + 8000, 10, 8) for i in range(300)]  # small, dense: not barns
    area = shapely.transform(box(x0 - 2000, y0 - 4000, x0 + 12000, y0 + 12000),
                             lambda xy: np.column_stack(inv.transform(xy[:, 0], xy[:, 1])))
    req = {"iso3": "KEN", "country": "Kenya", "region_id": "T1", "name": "Testshire", "geometry": mapping(area), "key": {}}
    google_polys = [(f"g{i}", s) for i, s in enumerate(sheds[:5])]
    lonlat = np.array([s.centroid.coords[0] for s in sheds[:5] + houses])
    ms_polys = [(f"m{i}", s) for i, s in enumerate(sheds[3:] + houses)]  # overlaps google on shed 3 and 4
    hooks = dict(google=lambda: (lonlat, google_polys), microsoft=lambda: ms_polys,
                 wc_sample=lambda lon, lat: np.full(len(lon), 40))
    return req, hooks, tmp_path


def test_utm():
    assert ri.utm_crs(36.8, -1.2) == "EPSG:32737"
    assert ri.utm_crs(-54.3, -24.5) == "EPSG:32721"
    assert ri.utm_crs(2.35, 48.85) == "EPSG:32631"


def test_import_writes_pack(region):
    req, hooks, tmp = region
    entry = ri.run_import(req, log=lambda m: None, **hooks)
    pack = tmp / "regions" / entry["key"]
    s = json.loads((pack / "structures.geojson").read_text(encoding="utf-8"))["features"]
    meta = json.loads((pack / "meta.json").read_text(encoding="utf-8"))
    assert entry["key"] == "KEN-T1" and len(s) == entry["structures"] == meta["structures"] == 6
    assert meta["duplicates_merged"] == 2
    props = [f["properties"] for f in s]
    assert all(p["county_id"] == "KEN-T1" and p["country"] == "KEN" and p["id"].startswith("KEN-T1:") for p in props)
    assert {p["housing"] for p in props} == {"poultry", "pig"}
    assert max(p["group_size"] for p in props) == 4
    roofs = json.loads((pack / "roofs.geojson").read_text(encoding="utf-8"))["features"]
    assert len(roofs) == 5 * len(s)
    idx = json.loads((tmp / "regions" / "index.json").read_text(encoding="utf-8"))
    assert [e["key"] for e in idx] == ["KEN-T1"]


def test_builtup_and_density_excluded(region):
    req, hooks, tmp = region
    hooks["wc_sample"] = lambda lon, lat: np.full(len(lon), 50)  # every barn on built-up land
    entry = ri.run_import(req, log=lambda m: None, **hooks)
    assert entry["structures"] == 0


def test_rejects_huge_area(region):
    req, hooks, _ = region
    req["geometry"] = mapping(box(10, 0, 20, 10))
    with pytest.raises(ri.ImportStop):
        ri.run_import(req, log=lambda m: None, **hooks)
