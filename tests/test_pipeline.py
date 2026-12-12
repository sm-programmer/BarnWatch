"""Fast pipeline tests: no network, no Earth Engine."""
import math

import numpy as np
import pandas as pd
import pytest
import shapely
from shapely import affinity
from shapely.geometry import Polygon, box

from farmfinder.candidates import cluster_and_tier, density_per_km2, measure_frame, process
from farmfinder.geometry import (axial_diff, box_polygon_5880, load_config, measure,
                                 project_geoms, screen_and_clip, to_5880, to_wgs84)

CFG = load_config()
X0, Y0 = to_5880(-54.1, -24.5)  # a point inside the study box


def rect(w, l, cx=X0, cy=Y0, angle=0.0):
    r = box(cx - l / 2, cy - w / 2, cx + l / 2, cy + w / 2)
    return affinity.rotate(r, angle, origin=(cx, cy)) if angle else r


def frame(geoms):
    df = pd.DataFrame({"id": [f"r{i}" for i in range(len(geoms))], "confidence": None,
                       "geometry": geoms})
    return measure_frame(df)


def test_rectangle_measures():
    a, w, l, asp, o = measure(rect(12, 125))
    assert a == pytest.approx(1500)
    assert w == pytest.approx(12) and l == pytest.approx(125)
    assert asp == pytest.approx(125 / 12, rel=1e-6)  # about 10.4
    assert o == pytest.approx(0, abs=1e-6) or o == pytest.approx(180, abs=1e-6)


def test_rotation_invariant():
    a, w, l, asp, o = measure(rect(12, 125, angle=37))
    assert a == pytest.approx(1500) and asp == pytest.approx(125 / 12, rel=1e-3)
    assert o == pytest.approx(37, abs=0.01)


def test_degrees_projected_matches_metres():
    # Build a rectangle in degrees whose projected size is about 12 x 125 m.
    lon, lat = to_wgs84(X0, Y0)
    dlon = 125 / (111320 * math.cos(math.radians(lat)))
    dlat = 12 / 110574
    deg = box(lon, lat, lon + dlon, lat + dlat)
    proj = project_geoms([deg])[0]
    assert proj.area == pytest.approx(1500, rel=0.01)


def test_two_parallel_close_is_one_tier_b_group():
    df = frame([rect(12, 120), rect(12, 120, cy=Y0 + 20)])
    c = cluster_and_tier(df, "google", CFG)
    assert c["cluster_id"].nunique() == 1 and set(c["tier"]) == {"B"}


def test_two_far_apart_are_two_groups():
    df = frame([rect(12, 120), rect(12, 120, cy=Y0 + 500)])
    c = cluster_and_tier(df, "google", CFG)
    assert c["cluster_id"].nunique() == 2 and set(c["tier"]) == {"B"}


def test_three_parallel_equal_is_tier_a():
    df = frame([rect(12, 120, cy=Y0 + k * 30) for k in range(3)])
    c = cluster_and_tier(df, "microsoft", CFG)
    assert c["cluster_id"].nunique() == 1 and set(c["tier"]) == {"A"}
    assert c["cluster_id"].iloc[0].startswith("m_c_")


def test_orientation_spread_15_is_other():
    df = frame([rect(12, 120, cy=Y0 + k * 30, angle=a) for k, a in enumerate([0, 7.5, 15])])
    c = cluster_and_tier(df, "google", CFG)
    assert set(c["tier"]) == {"other"}


def test_axial_diff_wraps():
    assert axial_diff(2, 178) == pytest.approx(4)
    assert axial_diff(0, 90) == pytest.approx(90)


def test_density_rule_dense_cluster():
    # 50 points within 100 m: each sees all 50 (itself included): 50/(pi*0.25) > 40.
    rng = np.random.default_rng(0)
    ax, ay = X0 + rng.uniform(0, 100, 50), Y0 + rng.uniform(0, 100, 50)
    d = density_per_km2(ax, ay, 500)
    assert np.all(d > 40)
    lone = density_per_km2(np.array([X0, X0 + 5000]), np.array([Y0, Y0]), 500)
    assert np.all(lone == pytest.approx(1 / (math.pi * 0.25)))


def test_process_candidate_frame_integrity():
    geoms = [rect(12, 120, cy=Y0 + k * 30) for k in range(3)] + [rect(12, 120, cx=X0 + 3000),
                                                                  rect(5, 5, cx=X0 + 6000)]
    fp = frame(geoms)
    cand, counts = process(fp, np.zeros(len(fp), dtype=int), "google", CFG)
    assert counts["candidates"] == 4  # the 5x5 m square fails the barn-like filter
    assert cand["id"].is_unique and cand["id"].str.match(r"^g_[0-9a-f]{10}$").all()
    assert not shapely.is_empty(cand["geometry"].to_numpy()).any()
    assert set(cand["tier"]) <= {"A", "B", "other"}


def test_builtup_exclusion():
    fp = frame([rect(12, 120), rect(12, 120, cx=X0 + 3000)])
    cand, counts = process(fp, np.array([50, 10]), "microsoft", CFG)
    assert counts["removed_builtup"] == 1 and counts["candidates"] == 1


def test_box_area_and_clip():
    bp = box_polygon_5880(CFG["box_wgs84"])
    assert bp.area / 1e6 == pytest.approx(2476, rel=0.005)
    assert len(bp.exterior.coords) == 401
    inside, edge = rect(12, 120), rect(12, 120, cx=X0 + 1e6)
    bad_far = Polygon([(X0 + 1e6, Y0), (X0 + 1e6 + 10, Y0 + 10), (X0 + 1e6 + 10, Y0), (X0 + 1e6, Y0 + 10)])
    out, keep, c = screen_and_clip(np.array([inside, edge, bad_far], dtype=object), bp, "t")
    assert c == {"input": 3, "skipped_bad_geometry_disjoint": 1, "dropped_empty_after_clip": 1, "in_box": 1}


def test_bad_geometry_inside_box_stops():
    bowtie = Polygon([(X0, Y0), (X0 + 10, Y0 + 10), (X0 + 10, Y0), (X0, Y0 + 10)])
    with pytest.raises(RuntimeError):
        screen_and_clip(np.array([bowtie], dtype=object), box_polygon_5880(CFG["box_wgs84"]), "t")
