"""Google Open Buildings v3 loader (files exported from Earth Engine via Drive)."""
from __future__ import annotations

import csv
import hashlib
import json
import sys
from pathlib import Path

import pandas as pd
import shapely
from shapely.geometry import shape

from .geometry import ROOT

RAW_DIR = ROOT / "data" / "raw" / "google"
ASSET = "GOOGLE/Research/open-buildings/v3/polygons"
EXPECTED_UNIQUE = 117604
ASSUMED_CONFIDENCE = 1.0
CONFIDENCE_NOTE = "assumed 1.0 for all rows; the export has no confidence column"


class GoogleStop(RuntimeError):
    pass


def _detect(path: Path) -> str:
    with open(path, "rb") as f:
        head = f.read(4096).lstrip()
    if head.startswith(b"{"):
        return "geojson"
    first = head.split(b"\n", 1)[0].decode("utf-8", "replace")
    if ".geo" in next(csv.reader([first])):
        return "csv"
    return "unknown"


def _rows_geojson(path: Path):
    d = json.loads(path.read_text(encoding="utf-8"))
    if d.get("type") != "FeatureCollection":
        raise GoogleStop(f"{path.name}: not a FeatureCollection")
    for ft in d["features"]:
        yield ft.get("properties") or {}, ft.get("geometry")


def _rows_csv(path: Path):
    csv.field_size_limit(sys.maxsize if sys.maxsize < 2**31 else 2**31 - 1)
    with open(path, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            geo = row.pop(".geo")
            yield row, json.loads(geo) if geo else None


def load(raw_dir: Path = RAW_DIR) -> tuple[pd.DataFrame, dict]:
    """Read every file in raw_dir. Returns WGS84 frame (id, confidence, geometry) and counts."""
    files = sorted(p for p in raw_dir.iterdir() if p.is_file()) if raw_dir.exists() else []
    if not files:
        raise GoogleStop(f"{raw_dir} is empty. Run scripts/export_google_tiles.py first.")
    kinds = {p.name: _detect(p) for p in files}
    unknown = [n for n, k in kinds.items() if k == "unknown"]
    if unknown:
        raise GoogleStop(f"Unrecognised files in {raw_dir}: {unknown[:5]}")
    size_mb = sum(p.stat().st_size for p in files) / 1e6
    exts = sorted({p.suffix for p in files})
    print(f"google inventory: {len(files)} files, {exts}, "
          f"{sum(k == 'geojson' for k in kinds.values())} geojson / "
          f"{sum(k == 'csv' for k in kinds.values())} csv, {size_mb:.1f} MB")

    ids, conf, geoms = [], [], []
    null_geom = 0
    for p in files:
        rows = _rows_geojson(p) if kinds[p.name] == "geojson" else _rows_csv(p)
        for props, geom in rows:
            g = shape(geom) if geom else shapely.Point()  # empty, handled by screen_and_clip
            null_geom += geom is None
            rid = props.get("ff_id") or props.get("system:index")
            if not rid:
                rid = hashlib.sha1(shapely.to_wkb(g)).hexdigest()
            # The Drive export carries no confidence column. Per the human's
            # instruction, every Google row is assigned 1.0 (assumed, not measured).
            ids.append(str(rid))
            conf.append(ASSUMED_CONFIDENCE)
            geoms.append(g)

    df = pd.DataFrame({"id": ids, "confidence": conf, "geometry": geoms})
    rows = len(df)
    df = df.drop_duplicates("id", keep="first").reset_index(drop=True)
    counts = {"rows_read": rows, "duplicate_ids_dropped": rows - len(df),
              "unique": len(df), "null_geometry": int(null_geom),
              "confidence": CONFIDENCE_NOTE}
    print(f"google rows {rows}, duplicates dropped {counts['duplicate_ids_dropped']}, "
          f"unique {len(df)}")
    if len(df) != EXPECTED_UNIQUE:
        raise GoogleStop(f"unique rows {len(df)} != expected {EXPECTED_UNIQUE}")
    return df, counts
