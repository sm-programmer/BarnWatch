"""Per-source summary row, run manifest and footprint overlay PNGs."""
from __future__ import annotations

import hashlib
import importlib.metadata as md
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from .geometry import ROOT

OUT = ROOT / "outputs"
LIBS = ["geopandas", "shapely", "pyproj", "pandas", "numpy", "scipy", "pyyaml", "requests",
        "mercantile", "earthengine-api", "pyarrow", "matplotlib"]


def sha256_file(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def summary_row(source: str, counts: dict, cand: pd.DataFrame, box_km2: float) -> dict:
    groups = cand.drop_duplicates("cluster_id")["tier"].value_counts()
    n = len(cand)
    big = int((cand["area_m2"] > 3500).sum())
    w = cand["width_m"].to_numpy()
    p10, med, p90 = (np.percentile(w, [10, 50, 90]) if n else (np.nan,) * 3)
    return {
        "source": source,
        "footprints_in_box": counts["footprints_in_box"],
        "removed_builtup": counts["removed_builtup"],
        "removed_density": counts["removed_density"],
        "removed_union": counts["removed_union"],
        "after_exclusions": counts["after_exclusions"],
        "candidates": n,
        "groups_total": int(groups.sum()),
        "groups_A": int(groups.get("A", 0)),
        "groups_B": int(groups.get("B", 0)),
        "groups_other": int(groups.get("other", 0)),
        "whole_box_density_per_km2": round(counts["footprints_in_box"] / box_km2, 3),
        "area_gt_3500_count": big,
        "area_gt_3500_share": round(big / n, 4) if n else None,
        "width_p10_m": round(float(p10), 2),
        "width_median_m": round(float(med), 2),
        "width_p90_m": round(float(p90), 2),
    }


def write_manifest(cfg_text: bytes, box: dict, box_km2: float, sources: dict, outputs: list[Path]):
    m = {
        "timestamp": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "config_sha256": hashlib.sha256(cfg_text).hexdigest(),
        "box_wgs84": box, "box_area_km2": round(box_km2, 3), "crs": "EPSG:5880",
        "sources": sources,
        "libraries": {lib: md.version(lib) for lib in LIBS},
        "outputs": {str(p.relative_to(ROOT)).replace("\\", "/"): sha256_file(p) for p in outputs},
    }
    path = OUT / "run_manifest.json"
    path.write_text(json.dumps(m, indent=2), encoding="utf-8")
    return path


def overlay_png(source: str, fp_geoms, cand: pd.DataFrame, box_poly, color: str) -> Path:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.collections import PolyCollection

    fig, ax = plt.subplots(figsize=(10, 10), dpi=150)
    bx, by = box_poly.exterior.xy
    ax.plot(bx, by, color="#444", lw=0.8)
    for geoms, kw in ((fp_geoms, dict(facecolor="#bbbbbb", edgecolor="none")),
                      (cand["geometry"].to_numpy(), dict(facecolor=color, edgecolor=color, linewidth=0.6))):
        rings = [np.asarray(p.exterior.coords) for g in geoms for p in getattr(g, "geoms", [g])
                 if p.geom_type == "Polygon"]
        ax.add_collection(PolyCollection(rings, **kw))
    ax.autoscale_view()
    ax.set_aspect("equal")
    ax.set_axis_off()
    ax.set_title(f"{source}: {len(cand)} candidates (colour) on all footprints in box (grey), EPSG:5880",
                 fontsize=9)
    path = OUT / f"overlay_{source}.png"
    fig.savefig(path, bbox_inches="tight")
    plt.close(fig)
    return path
