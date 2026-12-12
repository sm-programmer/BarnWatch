"""JS query (viewer/query.js + vendored proj4js, run in node) vs Python brute force."""
import json
import math
import shutil
import subprocess

import pytest

from conftest import ROOT, real_or_skip
from farmfinder.geometry import load_config, to_5880

B = load_config()["box_wgs84"]
POINTS = [((B["west"] + B["east"]) / 2, (B["south"] + B["north"]) / 2),
          (B["west"] + 0.08, B["south"] + 0.07), (B["east"] - 0.1, B["north"] - 0.05),
          (B["west"] + 0.3, B["north"] - 0.2), (B["east"] - 0.05, B["south"] + 0.05)]
RADIUS_KM = 10
NODE = shutil.which("node")


def run_js(data_dir):
    if not NODE:
        pytest.skip("SKIPPED: node not installed")
    r = subprocess.run([NODE, str(ROOT / "tests/js/parity.js"), str(ROOT / "viewer"), str(data_dir),
                        json.dumps(POINTS), str(RADIUS_KM)], capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


def brute(data_dir, x, y):
    out = {}
    for s in ("google", "microsoft"):
        props = [f["properties"] for f in json.loads(
            (data_dir / "restricted" / f"candidates_{s}.geojson").read_text())["features"]]
        d = [(math.hypot(p["x_m"] - x, p["y_m"] - y), p) for p in props]
        inside = [(dd, p) for dd, p in d if dd <= RADIUS_KM * 1000]
        out[s] = {"count": len(inside), "groups": len({p["cluster_id"] for _, p in inside}),
                  "area_m2": sum(p["area_m2"] for _, p in inside), "nearest_m": min(dd for dd, _ in d)}
    return out


def check(data_dir):
    js = run_js(data_dir)
    for (lon, lat), j in zip(POINTS, js):
        x, y = to_5880(lon, lat)
        assert math.hypot(j["x"] - x, j["y"] - y) < 1.0, "proj4js vs pyproj over 1 m"
        py = brute(data_dir, x, y)
        for s in py:
            assert j["res"][s]["count"] == py[s]["count"]
            assert j["res"][s]["groups"] == py[s]["groups"]
            assert j["res"][s]["area_m2"] == pytest.approx(py[s]["area_m2"], abs=0.5)
            assert abs(j["res"][s]["nearest_m"] - py[s]["nearest_m"]) < 1.0


def test_parity_fixture(fixture_viewer):
    check(fixture_viewer)


def test_parity_real():
    check(real_or_skip())


def test_proj4_vs_pyproj_report():
    js = run_js(real_or_skip())
    worst = max(math.hypot(j["x"] - to_5880(*p)[0], j["y"] - to_5880(*p)[1]) for p, j in zip(POINTS, js))
    print(f"proj4js vs pyproj max difference {worst:.6f} m on 5 points")
    assert worst < 1.0
