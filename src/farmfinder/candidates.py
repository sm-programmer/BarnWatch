"""Per-source processing (spec 4.4). Each source is run on its own; never combined."""
from __future__ import annotations

import hashlib
import math

import numpy as np
import pandas as pd
import shapely
from scipy.spatial import cKDTree

from .geometry import axial_diff, measure

PREFIX = {"google": "g_", "microsoft": "m_"}


def measure_frame(df: pd.DataFrame) -> pd.DataFrame:
    """Add measurements and anchor/centroid coordinates to a clipped EPSG:5880 frame."""
    m = np.array([measure(g) for g in df["geometry"]], dtype=float)
    out = df.copy()
    out["area_m2"], out["width_m"], out["length_m"], out["aspect_ratio"], out["orientation_deg"] = m.T
    anchors = shapely.point_on_surface(df["geometry"].to_numpy())  # = representative_point()
    out["ax"], out["ay"] = shapely.get_x(anchors), shapely.get_y(anchors)
    cents = shapely.centroid(df["geometry"].to_numpy())
    out["x_m"], out["y_m"] = shapely.get_x(cents), shapely.get_y(cents)
    return out


def density_per_km2(ax: np.ndarray, ay: np.ndarray, radius_m: float) -> np.ndarray:
    """Anchor points within radius_m of each anchor, per km2.

    Implementation choices (not fixed by the spec's wording and a likely cause of
    differences from earlier runs): the count INCLUDES the point itself, and it
    uses ALL footprints of the source in the box, before any exclusion.
    """
    pts = np.column_stack([ax, ay])
    counts = cKDTree(pts).query_ball_point(pts, r=radius_m, return_length=True)
    return counts / (math.pi * (radius_m / 1000.0) ** 2)


def _union_find(n: int, pairs) -> np.ndarray:
    parent = np.arange(n)

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for a, b in pairs:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb)] = min(ra, rb)
    return np.array([find(i) for i in range(n)])


def cluster_and_tier(c: pd.DataFrame, source: str, cfg: dict) -> pd.DataFrame:
    """Connected components on centroid distance, then Tier A / B / other per group."""
    c = c.reset_index(drop=True).copy()
    if c.empty:
        c["cluster_id"], c["tier"] = pd.Series(dtype=str), pd.Series(dtype=str)
        return c
    pts = np.column_stack([c["x_m"], c["y_m"]])
    pairs = cKDTree(pts).query_pairs(r=cfg["cluster_distance_m"])
    roots = _union_find(len(c), sorted(pairs))
    ta = cfg["tier_A"]
    cluster_id = np.empty(len(c), dtype=object)
    tier = np.empty(len(c), dtype=object)
    for r in np.unique(roots):
        idx = np.flatnonzero(roots == r)
        members = sorted(c["id"].iloc[idx])
        cid = PREFIX[source] + "c_" + hashlib.sha1("|".join(members).encode()).hexdigest()[:10]
        n = len(idx)
        if n < ta["min_buildings"]:
            t = "B"  # 1 or 2 buildings
        else:
            o = c["orientation_deg"].to_numpy()[idx]
            a = c["area_m2"].to_numpy()[idx]
            max_od = max(axial_diff(o[i], o[j]) for i in range(n) for j in range(i + 1, n))
            ok = max_od <= ta["max_orientation_diff_deg"] and a.max() / a.min() <= ta["max_area_ratio"]
            t = "A" if ok else "other"
        cluster_id[idx], tier[idx] = cid, t
    c["cluster_id"], c["tier"] = cluster_id, tier
    return c


def candidate_id(raw_id: str, source: str) -> str:
    return PREFIX[source] + hashlib.sha1(str(raw_id).encode()).hexdigest()[:10]


def process(fp: pd.DataFrame, wc_class: np.ndarray, source: str, cfg: dict):
    """fp: measured, clipped EPSG:5880 footprints of one source. Returns (candidates, counts)."""
    ex = cfg["exclude"]
    builtup = np.asarray(wc_class) == ex["worldcover_class"]
    dens = density_per_km2(fp["ax"].to_numpy(), fp["ay"].to_numpy(), ex["density_radius_m"])
    dense = dens > ex["density_per_km2_gt"]
    keep = ~builtup & ~dense
    surv = fp[keep]
    bl = cfg["barn_like"]
    barn = (surv["area_m2"].between(*bl["area_m2"]) & (surv["aspect_ratio"] >= bl["aspect_ratio_min"])
            & surv["width_m"].between(*bl["width_m"]))
    cand = surv[barn].copy()
    cand["raw_id"] = cand["id"]
    cand["id"] = [candidate_id(i, source) for i in cand["raw_id"]]
    cand = cluster_and_tier(cand, source, cfg)
    counts = {"footprints_in_box": int(len(fp)), "removed_builtup": int(builtup.sum()),
              "removed_density": int(dense.sum()), "removed_union": int((builtup | dense).sum()),
              "after_exclusions": int(keep.sum()), "candidates": int(len(cand))}
    print(f"{source}: removed built-up {counts['removed_builtup']}, density "
          f"{counts['removed_density']}, union {counts['removed_union']}; after exclusions "
          f"{counts['after_exclusions']}; candidates {counts['candidates']}")
    return cand, counts
