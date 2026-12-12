"""Generate SYNTHETIC test fixtures (about 20 candidates per source) for viewer tests.

These are made-up shapes for tests only. They are never shown as results.
Usage: python scripts/make_fixtures.py OUT_DIR  (writes OUT_DIR/work and OUT_DIR/outputs)
"""
from __future__ import annotations

import csv
import json
import sys
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
from shapely import affinity
from shapely.geometry import box

from farmfinder.candidates import cluster_and_tier, measure_frame
from farmfinder.geometry import CRS, box_polygon_5880, load_config, to_5880

SOURCES = ["google", "microsoft"]


def make(out: Path, seed: int = 7) -> Path:
    cfg = load_config()
    rng = np.random.default_rng(seed)
    work, outputs = out / "work", out / "outputs"
    work.mkdir(parents=True, exist_ok=True)
    outputs.mkdir(parents=True, exist_ok=True)
    b = cfg["box_wgs84"]
    rows, srcs = [], {}
    for s_i, src in enumerate(SOURCES):
        geoms = []
        # 5 compact groups of 3 parallel buildings, plus 6 singles.
        for g in range(5):
            lon = rng.uniform(b["west"] + 0.05, b["east"] - 0.05)
            lat = rng.uniform(b["south"] + 0.05, b["north"] - 0.05)
            x, y = to_5880(lon, lat)
            ang = rng.uniform(0, 180)
            for k in range(3):
                r = box(x - 60, y + k * 30 - 6, x + 60, y + k * 30 + 6)
                geoms.append(affinity.rotate(r, ang if g % 2 == 0 else ang + 12 * k, origin=(x, y)))
        for _ in range(6):
            x, y = to_5880(rng.uniform(b["west"] + 0.02, b["east"] - 0.02),
                           rng.uniform(b["south"] + 0.02, b["north"] - 0.02))
            geoms.append(box(x - 55, y - 7, x + 55, y + 7))
        df = pd.DataFrame({"id": [f"fixture_{src}_{i:03d}" for i in range(len(geoms))],
                           "confidence": 1.0 if src == "google" else None, "geometry": geoms})
        c = measure_frame(df)
        c["raw_id"] = c["id"]
        c["id"] = [f"{src[0]}_fx{i:08d}" for i in range(len(c))]
        c = cluster_and_tier(c, src, cfg)
        gpd.GeoDataFrame(c, geometry="geometry", crs=CRS).to_file(work / f"candidates_{src}.gpkg", driver="GPKG")
        tiers = c.drop_duplicates("cluster_id")["tier"].value_counts()
        rows.append({"source": src, "footprints_in_box": 1000 + s_i, "removed_builtup": 0,
                     "removed_density": 0, "removed_union": 0, "after_exclusions": 100,
                     "candidates": len(c), "groups_total": int(tiers.sum()),
                     "groups_A": int(tiers.get("A", 0)), "groups_B": int(tiers.get("B", 0)),
                     "groups_other": int(tiers.get("other", 0)), "whole_box_density_per_km2": 0.4,
                     "area_gt_3500_count": 0, "area_gt_3500_share": 0, "width_p10_m": 12,
                     "width_median_m": 12, "width_p90_m": 14})
        srcs[src] = {"release": "FIXTURE"}
    with open(outputs / "t3_source_summary.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    (outputs / "run_manifest.json").write_text(json.dumps({
        "timestamp": "2000-01-01T00:00:00+00:00", "config_sha256": "f" * 64, "crs": "EPSG:5880",
        "box_wgs84": b, "box_area_km2": box_polygon_5880(b).area / 1e6, "sources": srcs}))
    return out


if __name__ == "__main__":
    print(make(Path(sys.argv[1])))
