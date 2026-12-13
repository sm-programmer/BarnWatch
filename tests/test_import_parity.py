"""The browser importer (viewer/import-core.js) must give the same barns as the Python
importer it was ported from. Both run on the same synthetic county; needs Node."""
import json
import math
import shutil
import subprocess

import numpy as np
import pytest
import shapely
import yaml
from pyproj import Transformer
from shapely import affinity
from shapely.geometry import Polygon, box, mapping

from farmfinder import region_import as ri
from farmfinder.geometry import ROOT

NODE = shutil.which("node")
LON0, LAT0 = 36.80, -1.20  # Kenya, UTM 37S


def _rules():
    return json.loads((ROOT / "viewer" / "data" / "world" / "rules.json").read_text(encoding="utf-8"))


def test_rules_match_python():
    """rules.json is what the browser uses; it must equal config.yaml and the Python constants."""
    r, cfg = _rules(), yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))
    for k in ("barn_like", "exclude", "cluster_distance_m", "tier_A"):
        assert r[k] == cfg[k], k
    app = ri._app_module()
    assert r["weights"] == app.WEIGHTS
    assert [tuple(x) for x in r["levels"]] == app.LEVELS
    assert (r["roof_steps"], r["roof_pitch_deg"]) == (app.ROOF_STEPS, app.ROOF_PITCH_DEG)
    assert (r["min_confidence"], r["max_area_km2"], r["max_google_buildings"]) == (ri.MIN_CONFIDENCE, ri.MAX_AREA_KM2, ri.MAX_GOOGLE_BUILDINGS)


def _county():
    """Footprints in metres around (x0, y0), returned in lon/lat with the county polygon."""
    crs = ri.utm_crs(LON0, LAT0)
    fwd = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    inv = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    x0, y0 = fwd.transform(LON0, LAT0)
    to_ll = lambda g: shapely.transform(g, lambda xy: np.column_stack(inv.transform(xy[:, 0] + x0, xy[:, 1] + y0)))
    rng = np.random.default_rng(7)
    sheds = []
    for f in range(14):  # farms: rows of 2-6 parallel sheds with varied size and rotation
        cx, cy = rng.uniform(-1500, 11000), rng.uniform(-3500, 9000)
        ang, n = rng.uniform(0, 180), int(rng.integers(1, 7))
        L0, W0 = rng.uniform(60, 150), rng.uniform(9, 17)
        y = 0.0
        for i in range(n):
            # real sheds are never exact copies: vary size and spacing a little so no two values tie
            L, W = L0 * rng.uniform(0.97, 1.03), W0 * rng.uniform(0.97, 1.03)
            s = box(-L / 2, y - W / 2, L / 2, y + W / 2)
            if f % 4 == 0 and i == n - 1:
                s = box(-L / 2, y - W / 2, L * 0.6, y + W / 2)  # one odd-sized shed
            y += W + rng.uniform(14, 22)
            sheds.append(affinity.translate(affinity.rotate(s, ang, origin=(0, 0)), cx, cy))
    sheds.append(Polygon([(0, 0), (60, 0), (60, 12), (12, 12), (12, 40), (0, 40)]).buffer(0))  # L-shape, not barn-like
    edge = box(12000 - 40, 2000, 12000 + 60, 2014)  # straddles the county's east edge: clipped
    houses = [box(8000 + (i % 20) * 15, 8000 + (i // 20) * 15, 8010 + (i % 20) * 15, 8008 + (i // 20) * 15) for i in range(300)]
    village_barn = box(8100, 8150, 8200, 8164)  # barn-shaped but inside the dense village
    bowtie = Polygon([(500, 500), (600, 514), (600, 500), (500, 514)])  # invalid
    area = box(-2000, -4000, 12000, 12000)
    ll = lambda gs: [to_ll(g) for g in gs]
    g_sheds = ll(sheds[: len(sheds) // 2 + 3] + [edge, village_barn, bowtie])
    m_sheds = ll(sheds[len(sheds) // 2 :] + [edge] + houses)  # 3 sheds overlap Google: duplicates
    north = inv.transform(x0, y0 + 6000)[1]  # land cover is built-up north of this latitude
    return to_ll(area), g_sheds, m_sheds, ll(houses), north


@pytest.mark.skipif(not NODE, reason="node is not installed")
def test_browser_core_matches_python(tmp_path, monkeypatch):
    monkeypatch.setattr(ri, "REGIONS", tmp_path / "regions")
    area, g_sheds, m_sheds, houses, north = _county()
    req = {"iso3": "KEN", "country": "Kenya", "region_id": "P1", "name": "Paritysh", "geometry": mapping(area)}
    g_polys = [(f"G{i:03d}", s) for i, s in enumerate(g_sheds)]
    lonlat = np.array([s.centroid.coords[0] for s in g_sheds + houses])
    m_polys = [(f"M{i:03d}", s) for i, s in enumerate(m_sheds)]
    wc = lambda lon, lat: np.where(np.asarray(lat) > north, 50, 40)
    entry = ri.run_import(dict(req, key={}), log=lambda m: None, google=lambda: (lonlat, g_polys), microsoft=lambda: m_polys, wc_sample=wc)
    pack = tmp_path / "regions" / entry["key"]
    py = {f["properties"]["id"]: f["properties"] for f in json.loads((pack / "structures.geojson").read_text(encoding="utf-8"))["features"]}
    py_meta = json.loads((pack / "meta.json").read_text(encoding="utf-8"))
    py_roofs = json.loads((pack / "roofs.geojson").read_text(encoding="utf-8"))["features"]

    inp = {"req": req, "rules": _rules(), "wc": {"builtup_north_of": north},
           "google": {"lonlat": lonlat.tolist(), "polys": [{"id": i, "geometry": mapping(g)} for i, g in g_polys]},
           "microsoft": [{"id": i, "geometry": mapping(g)} for i, g in m_polys]}
    f = tmp_path / "in.json"
    f.write_text(json.dumps(inp), encoding="utf-8")
    out = subprocess.run([NODE, str(ROOT / "tests" / "js" / "run_core.cjs"), str(f)], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    js_pack = json.loads(out.stdout)
    js = {ft["properties"]["id"]: ft["properties"] for ft in js_pack["structures"]["features"]}

    assert len(py) >= 25, "fixture should produce a real set of barns"
    assert py_meta["sources"]["google"]["removed_density"] >= 1 and py_meta["sources"]["google"]["removed_builtup"] >= 1
    assert sorted(js) == sorted(py)
    assert js_pack["meta"]["duplicates_merged"] == py_meta["duplicates_merged"] >= 1
    for src in ("google", "microsoft"):
        assert js_pack["meta"]["sources"][src] == py_meta["sources"][src], src
    assert len(js_pack["roofs"]["features"]) == len(py_roofs)
    for k, p in py.items():
        q = js[k]
        for f in ("level", "group_id", "group_size", "pattern", "housing", "n1", "n3", "n10", "county_id", "country", "crs"):
            assert q[f] == p[f], (k, f, q[f], p[f])
        assert abs(q["score"] - p["score"]) <= 0.11, (k, q["score"], p["score"])
        assert abs(q["area_m2"] - p["area_m2"]) <= 1 and abs(q["area3_m2"] - p["area3_m2"]) <= 3
        assert abs(q["width_m"] - p["width_m"]) <= 0.11 and abs(q["length_m"] - p["length_m"]) <= 0.11
        d = abs(q["orientation_deg"] - p["orientation_deg"]) % 180
        assert min(d, 180 - d) <= 0.11, (k, q["orientation_deg"], p["orientation_deg"])
        assert abs(q["nearest_m"] - p["nearest_m"]) <= 1
        assert abs(q["lat"] - p["lat"]) <= 2e-6 and abs(q["lon"] - p["lon"]) <= 2e-6
        assert all(abs(q["pct"][w] - p["pct"][w]) <= 0.0011 for w in p["pct"]), k
        assert abs(q["score_pct"] - p["score_pct"]) <= 0.0011
