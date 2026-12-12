"""Box geometry, projection and footprint measurement. All maths in EPSG:5880."""
from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import shapely
import yaml
from pyproj import Transformer
from shapely.geometry import Polygon

ROOT = Path(__file__).resolve().parents[2]
WGS84 = "EPSG:4326"
CRS = "EPSG:5880"

_to_5880 = Transformer.from_crs(WGS84, CRS, always_xy=True)
_to_wgs84 = Transformer.from_crs(CRS, WGS84, always_xy=True)


def load_config(name: str = "config.yaml") -> dict:
    with open(ROOT / name, encoding="utf-8") as f:
        return yaml.safe_load(f)


def to_5880(lon, lat):
    return _to_5880.transform(lon, lat)


def to_wgs84(x, y):
    return _to_wgs84.transform(x, y)


def project_geoms(geoms, to: str = CRS) -> np.ndarray:
    """Project an array of shapely geometries between WGS84 and EPSG:5880."""
    t = _to_5880 if to == CRS else _to_wgs84
    return shapely.transform(np.asarray(geoms, dtype=object),
                             lambda xy: np.column_stack(t.transform(xy[:, 0], xy[:, 1])))


def box_polygon_wgs84_ring(box: dict, n: int = 100) -> list[tuple[float, float]]:
    """WGS84 box ring with each edge densified to n vertices (corner counted once)."""
    s, w, nn, e = box["south"], box["west"], box["north"], box["east"]
    t = np.linspace(0.0, 1.0, n, endpoint=False)
    edges = [
        np.column_stack([w + (e - w) * t, np.full(n, s)]),   # south, west -> east
        np.column_stack([np.full(n, e), s + (nn - s) * t]),  # east, south -> north
        np.column_stack([e + (w - e) * t, np.full(n, nn)]),  # north, east -> west
        np.column_stack([np.full(n, w), nn + (s - nn) * t]), # west, north -> south
    ]
    return [tuple(p) for p in np.vstack(edges)]


def box_polygon_5880(box: dict) -> Polygon:
    ring = box_polygon_wgs84_ring(box)
    xs, ys = to_5880([p[0] for p in ring], [p[1] for p in ring])
    return Polygon(zip(xs, ys))


class GeometryStop(RuntimeError):
    """Raised when bad geometry cannot be shown to lie outside the box."""


def screen_and_clip(geoms_5880: np.ndarray, box_poly: Polygon, label: str):
    """Validate, clip to the box, and drop empty results. No repair.

    Invalid or empty geometry is skipped only if its bounding box is
    demonstrably disjoint from the box (an empty geometry has no extent and
    cannot intersect it). Any other bad geometry raises GeometryStop.
    Returns (clipped geometries, keep mask over the input, counts dict).
    """
    g = np.asarray(geoms_5880, dtype=object)
    empty = shapely.is_empty(g)
    valid = shapely.is_valid(g) & ~empty
    bad = ~valid
    bad_disjoint = np.zeros(len(g), dtype=bool)
    for i in np.flatnonzero(bad):
        if empty[i]:
            bad_disjoint[i] = True
            continue
        b = shapely.bounds(g[i])
        if np.all(np.isfinite(b)) and shapely.box(*b).disjoint(box_poly):
            bad_disjoint[i] = True
    stuck = bad & ~bad_disjoint
    if stuck.any():
        raise GeometryStop(f"{label}: {int(stuck.sum())} invalid geometries intersect the box "
                           f"(first index {int(np.flatnonzero(stuck)[0])}). No repair allowed.")
    clipped = np.full(len(g), None, dtype=object)
    clipped[valid] = shapely.intersection(g[valid], box_poly)
    nonempty = valid.copy()
    nonempty[valid] = ~shapely.is_empty(clipped[valid])
    counts = {
        "input": int(len(g)),
        "skipped_bad_geometry_disjoint": int(bad_disjoint.sum()),
        "dropped_empty_after_clip": int((valid & ~nonempty).sum()),
        "in_box": int(nonempty.sum()),
    }
    return clipped[nonempty], nonempty, counts


def axial_diff(a: float, b: float) -> float:
    """Smallest difference between two axial orientations in degrees (0-90)."""
    d = abs(a - b) % 180.0
    return min(d, 180.0 - d)


def measure(geom) -> tuple[float, float, float, float, float]:
    """Return area_m2, width_m, length_m, aspect_ratio, orientation_deg (axial, 0-180).

    Orientation is the long-axis angle of the minimum rotated rectangle, measured
    counter-clockwise from EPSG:5880 grid east.
    """
    area = geom.area
    mrr = geom.minimum_rotated_rectangle
    if mrr.geom_type != "Polygon":
        # Degenerate (zero-area) footprint: no rectangle to measure.
        return area, 0.0, 0.0, math.inf, float("nan")
    c = list(mrr.exterior.coords)
    e1 = (c[1][0] - c[0][0], c[1][1] - c[0][1])
    e2 = (c[2][0] - c[1][0], c[2][1] - c[1][1])
    l1, l2 = math.hypot(*e1), math.hypot(*e2)
    long_e = e1 if l1 >= l2 else e2
    length, width = max(l1, l2), min(l1, l2)
    orient = math.degrees(math.atan2(long_e[1], long_e[0])) % 180.0
    aspect = length / width if width > 0 else math.inf
    return area, width, length, aspect, orient
