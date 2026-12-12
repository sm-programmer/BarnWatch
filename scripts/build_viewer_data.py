"""Build viewer data files (spec section 6). Writes only into the output dir (default viewer/data/).

Usage: python scripts/build_viewer_data.py [--work DIR] [--outputs DIR] [--out DIR]
"""
from __future__ import annotations

import argparse
import csv
import json
import math
from pathlib import Path

import geopandas as gpd
import numpy as np
import shapely
import yaml
from shapely.geometry import box as sbox

from farmfinder.geometry import ROOT, box_polygon_5880, load_config, project_geoms, to_wgs84

SOURCES = ["google", "microsoft"]
FIELDS = ["id", "source", "tier", "cluster_id", "area_m2", "width_m", "length_m", "aspect_ratio",
          "orientation_deg", "confidence", "lat", "lon", "x_m", "y_m"]
INT_FIELDS = {"footprints_in_box", "removed_builtup", "removed_density", "removed_union",
              "after_exclusions", "candidates", "groups_total", "groups_A", "groups_B",
              "groups_other", "area_gt_3500_count"}


def rule_summary(cfg: dict) -> list[str]:
    b, e, t = cfg["barn_like"], cfg["exclude"], cfg["tier_A"]
    pct = round((t["max_area_ratio"] - 1) * 100)
    return [
        f"Candidate: building footprint, area {b['area_m2'][0]}-{b['area_m2'][1]} m2, aspect ratio "
        f"at least {b['aspect_ratio_min']}, width {b['width_m'][0]}-{b['width_m'][1]} m "
        "(minimum rotated rectangle).",
        f"Excluded: WorldCover class {e['worldcover_class']} (built-up) at the footprint point, and "
        f"footprints with more than {e['density_per_km2_gt']} same-source footprints per km2 within "
        f"{e['density_radius_m']} m.",
        f"Groups: candidates within {cfg['cluster_distance_m']} m (centroid distance) are connected.",
        f"Tier A: {t['min_buildings']} or more buildings, orientations within "
        f"{t['max_orientation_diff_deg']} degrees, areas within {pct}%. Tier B: 1 or 2 buildings. "
        f"Other: {t['min_buildings']} or more that fail Tier A.",
        "Each source is analysed separately and not deduplicated.",
    ]


def _num(v: str):
    if v in ("", None):
        return None
    f = float(v)
    return int(f) if f.is_integer() else f


def read_summary_csv(path: Path) -> dict:
    out = {}
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            out[r["source"]] = {k: (int(float(v)) if k in INT_FIELDS else _num(v))
                                for k, v in r.items() if k != "source"}
    return out


def _r(v, nd):
    return None if v is None or (isinstance(v, float) and math.isnan(v)) else round(float(v), nd)


def candidate_features(gdf: gpd.GeoDataFrame, source: str) -> list[dict]:
    lon, lat = to_wgs84(gdf["x_m"].to_numpy(), gdf["y_m"].to_numpy())
    geoms = project_geoms(gdf.geometry.to_numpy(), to="EPSG:4326")
    geoms = shapely.set_precision(geoms, 1e-7)  # about 1 cm; display only
    feats = []
    for i, row in enumerate(gdf.itertuples(index=False)):
        conf = row.confidence if source == "google" else None
        props = {
            "id": row.id, "source": source, "tier": row.tier, "cluster_id": row.cluster_id,
            "area_m2": _r(row.area_m2, 1), "width_m": _r(row.width_m, 2), "length_m": _r(row.length_m, 2),
            "aspect_ratio": _r(row.aspect_ratio, 2), "orientation_deg": _r(row.orientation_deg, 1),
            "confidence": _r(conf, 3), "lat": _r(lat[i], 7), "lon": _r(lon[i], 7),
            "x_m": _r(row.x_m, 2), "y_m": _r(row.y_m, 2),
        }
        feats.append({"type": "Feature", "geometry": shapely.geometry.mapping(geoms[i]),
                      "properties": props})
    return feats


def grid_cells(cands: dict, size: float, origin, suppress_below: int) -> list[dict]:
    counts: dict[tuple, dict] = {}
    for src, feats in cands.items():
        for f in feats:
            p = f["properties"]
            k = (math.floor((p["x_m"] - origin[0]) / size), math.floor((p["y_m"] - origin[1]) / size))
            counts.setdefault(k, {}).setdefault(src, 0)
            counts[k][src] += 1
    cells = []
    for (ix, iy), c in sorted(counts.items()):
        x0, y0 = origin[0] + ix * size, origin[1] + iy * size
        sq = shapely.segmentize(sbox(x0, y0, x0 + size, y0 + size), size / 10)
        ring = project_geoms([sq], to="EPSG:4326")[0].exterior.coords
        cell = {"id": f"{ix}_{iy}", "polygon": [[round(x, 6), round(y, 6)] for x, y in ring]}
        for src in cands:
            n = c.get(src, 0)
            cell[src] = {"n": None, "suppressed": True} if n < suppress_below else {"n": n, "suppressed": False}
        cells.append(cell)
    return cells


def integrity(cands: dict, summ: dict, box_poly) -> dict:
    grown = box_poly.buffer(50)
    out = {}
    for src in SOURCES:
        if src not in cands:
            out[src] = {"status": "MISSING", "pass": False}
            continue
        props = [f["properties"] for f in cands[src]]
        s = summ.get(src, {})
        groups = {}
        for p in props:
            groups[p["cluster_id"]] = p["tier"]
        by_tier = {t: sum(v == t for v in groups.values()) for t in ("A", "B", "other")}
        ids = [p["id"] for p in props]
        empty = sum(1 for f in cands[src] if not f["geometry"] or shapely.geometry.shape(f["geometry"]).is_empty)
        inside = shapely.contains_xy(grown, [p["x_m"] for p in props], [p["y_m"] for p in props])
        checks = {
            "buildings": {"viewer": len(props), "summary": s.get("candidates")},
            "groups_A": {"viewer": by_tier["A"], "summary": s.get("groups_A")},
            "groups_B": {"viewer": by_tier["B"], "summary": s.get("groups_B")},
            "groups_other": {"viewer": by_tier["other"], "summary": s.get("groups_other")},
        }
        for c in checks.values():
            c["pass"] = c["viewer"] == c["summary"]
        checks["unique_ids"] = {"pass": len(set(ids)) == len(ids)}
        checks["no_empty_geometry"] = {"empty": empty, "pass": empty == 0}
        checks["centroids_in_box_plus_50m"] = {"outside": int((~inside).sum()), "pass": bool(inside.all())}
        out[src] = {"status": "CHECKED", "checks": checks, "pass": all(c["pass"] for c in checks.values())}
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", type=Path, default=ROOT / "data/work")
    ap.add_argument("--outputs", type=Path, default=ROOT / "outputs")
    ap.add_argument("--out", type=Path, default=ROOT / "viewer/data")
    ap.add_argument("--precision", type=Path, default=ROOT / "data/input/precision.json")
    a = ap.parse_args(argv)

    cfg = load_config()
    ana = yaml.safe_load((ROOT / "analysis.yaml").read_text())
    box_poly = box_polygon_5880(cfg["box_wgs84"])
    manifest = json.loads((a.outputs / "run_manifest.json").read_text())
    summ = read_summary_csv(a.outputs / "t3_source_summary.csv")

    cands = {}
    for src in SOURCES:
        p = a.work / f"candidates_{src}.gpkg"
        if p.exists():
            cands[src] = candidate_features(gpd.read_file(p), src)
        else:
            print(f"{src}: {p} missing, source left out (not zero)")

    (a.out / "public").mkdir(parents=True, exist_ok=True)
    (a.out / "restricted").mkdir(parents=True, exist_ok=True)
    for src, feats in cands.items():
        (a.out / "restricted" / f"candidates_{src}.geojson").write_text(
            json.dumps({"type": "FeatureCollection", "features": feats}, separators=(",", ":")))

    grid = {"grid_size_m": ana["grid_size_m"], "grid_origin_m": ana["grid_origin_m"],
            "crs": "EPSG:5880", "suppress_below": ana["suppress_below"],
            "note": "n counts candidate buildings. Simple suppression does not defend against differencing.",
            "cells": grid_cells(cands, ana["grid_size_m"], ana["grid_origin_m"], ana["suppress_below"])}
    (a.out / "public" / "grid.json").write_text(json.dumps(grid, separators=(",", ":")))

    precision = {"status": "NOT_MEASURED", "value": None, "n": None, "rule_met": None}
    if a.precision.exists():
        pj = json.loads(a.precision.read_text())
        precision = {"status": "MEASURED", "value": pj["value"], "n": pj["n"], "rule_met": pj["rule_met"]}

    src_info = manifest["sources"]
    ex = ana.get("example_point")
    b = cfg["box_wgs84"]
    summary = {
        "run_date": manifest["timestamp"][:10],
        "config_sha256": manifest["config_sha256"],
        "box_wgs84": b, "crs": manifest["crs"],
        "example_point": ex or {"lat": (b["south"] + b["north"]) / 2, "lon": (b["west"] + b["east"]) / 2},
        "example_point_is_box_centre": not ex,
        "releases": {
            "google": f"Google Open Buildings {src_info.get('google', {}).get('release', 'v3')}",
            "microsoft": f"Microsoft GlobalML Building Footprints, release "
                         f"{src_info.get('microsoft', {}).get('release', 'unknown')}",
            "worldcover": "ESA WorldCover v200",
        },
        "rule_summary": rule_summary(cfg),
        "sources": summ,
        "precision": precision,
        "evidence": {"cross_source_agreement": "NOT_RUN", "ibge_ppm_join": "NOT_RUN"},
        "licences": {"google": "UNVERIFIED", "microsoft": "UNVERIFIED", "worldcover": "UNVERIFIED"},
    }
    (a.out / "summary.json").write_text(json.dumps(summary, indent=2))

    integ = integrity(cands, summ, box_poly)
    (a.out / "INTEGRITY.json").write_text(json.dumps(integ, indent=2))
    for src in SOURCES:
        i = integ[src]
        n = len(cands.get(src, []))
        print(f"{src}: {n} candidates written, integrity {'PASS' if i['pass'] else 'FAIL'}")
    print(f"grid: {len(grid['cells'])} cells")
    return integ


if __name__ == "__main__":
    main()
