"""Pipeline stages: load (GATE P1), worldcover (background), candidates (GATE P2).

Usage: python scripts/run_pipeline.py load|worldcover|candidates [--source google|microsoft]
"""
from __future__ import annotations

import argparse
import csv
import json
import sys

import geopandas as gpd
import numpy as np
import pandas as pd

from farmfinder import candidates, google, microsoft, summary, worldcover
from farmfinder.geometry import (CRS, ROOT, box_polygon_5880, load_config,
                                 project_geoms, screen_and_clip, to_wgs84)

WORK = ROOT / "data" / "work"
SOURCES = ["google", "microsoft"]
COLORS = {"google": "#56B4E9", "microsoft": "#E69F00"}


def stage_load(cfg, box_poly, sources):
    WORK.mkdir(parents=True, exist_ok=True)
    for src in sources:
        if src == "microsoft":
            sel, info = microsoft.manifest_rows(cfg["box_wgs84"])
            df, c0 = microsoft.load(microsoft.download(sel))
        else:
            df, c0 = google.load()
            info = {"asset": google.ASSET, "release": "v3", "confidence": google.CONFIDENCE_NOTE}
        g5880 = project_geoms(df["geometry"].to_numpy())
        clipped, keep, c1 = screen_and_clip(g5880, box_poly, src)
        fp = df[keep].reset_index(drop=True).copy()
        fp["geometry"] = clipped
        fp = candidates.measure_frame(fp)
        gpd.GeoDataFrame(fp, geometry="geometry", crs=CRS).to_parquet(WORK / f"footprints_{src}.parquet")
        counts = {**c0, **c1, "info": info}
        (WORK / f"load_{src}.json").write_text(json.dumps(counts, indent=2))
        print(f"{src}: skipped bad geometry (disjoint) {c1['skipped_bad_geometry_disjoint']}, "
              f"empty after clip {c1['dropped_empty_after_clip']}, footprints in box {c1['in_box']}")


def read_fp(src):
    return gpd.read_parquet(WORK / f"footprints_{src}.parquet")


def stage_worldcover(sources):
    for src in sources:
        fp = read_fp(src)
        lon, lat = to_wgs84(fp["ax"].to_numpy(), fp["ay"].to_numpy())
        wc = worldcover.sample(src, fp["id"].tolist(), np.asarray(lon), np.asarray(lat))
        print(f"worldcover {src}: done, class 50 at {int((wc == 50).sum())} of {len(wc)} anchors")


def stage_candidates(cfg, box_poly, sources):
    box_km2 = box_poly.area / 1e6
    out = summary.OUT
    out.mkdir(exist_ok=True)
    rows, src_info, written = [], {}, []
    for src in sources:
        fp = read_fp(src)
        wc = worldcover.cached(src, fp["id"].tolist())
        if wc is None:
            sys.exit(f"STOP: no complete WorldCover cache for {src}. Run the worldcover stage.")
        cand, counts = candidates.process(pd.DataFrame(fp), wc, src, cfg)
        gpkg = WORK / f"candidates_{src}.gpkg"
        gpd.GeoDataFrame(cand, geometry="geometry", crs=CRS).to_file(gpkg, driver="GPKG")
        rows.append(summary.summary_row(src, counts, cand, box_km2))
        load = json.loads((WORK / f"load_{src}.json").read_text())
        src_info[src] = {**load.pop("info"), "load_counts": load, "step_counts": counts}
        written.append(summary.overlay_png(src, fp.geometry.to_numpy(), cand, box_poly, COLORS[src]))
    csv_path = out / "t3_source_summary.csv"
    with open(csv_path, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)
    written.insert(0, csv_path)
    summary.write_manifest((ROOT / "config.yaml").read_bytes(), cfg["box_wgs84"], box_km2,
                           src_info, written)
    for r in rows:
        print(f"{r['source']}: candidates {r['candidates']}, groups A/B/other "
              f"{r['groups_A']}/{r['groups_B']}/{r['groups_other']}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["load", "worldcover", "candidates"])
    ap.add_argument("--source", choices=SOURCES)
    a = ap.parse_args()
    cfg = load_config()
    box_poly = box_polygon_5880(cfg["box_wgs84"])
    print(f"box area {box_poly.area / 1e6:.1f} km2")
    sources = [a.source] if a.source else SOURCES
    if a.stage == "load":
        stage_load(cfg, box_poly, sources)
    elif a.stage == "worldcover":
        stage_worldcover(sources)
    else:
        stage_candidates(cfg, box_poly, sources)


if __name__ == "__main__":
    main()
