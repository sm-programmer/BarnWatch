"""ESA WorldCover v200 sampling at footprint anchor points via Earth Engine.

Chunks of 500 points, 3 attempts per chunk, results cached in
data/work/worldcover_<source>.parquet keyed by sha256(asset + ids). Completed
chunks are flushed to a .partial.parquet so a rerun resumes. A chunk that
still fails, or returns a missing value, stops the run: no zeros are filled in.
"""
from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path

import numpy as np
import pandas as pd

from .geometry import ROOT

ASSET = "ESA/WorldCover/v200"
BAND = "Map"
CHUNK = 500
WORK = ROOT / "data" / "work"


class WorldCoverStop(RuntimeError):
    pass


def cache_key(ids) -> str:
    h = hashlib.sha256(ASSET.encode())
    for i in ids:
        h.update(b"\0" + str(i).encode())
    return h.hexdigest()


def cached(source: str, ids) -> np.ndarray | None:
    path = WORK / f"worldcover_{source}.parquet"
    if not path.exists():
        return None
    df = pd.read_parquet(path)
    if df["key"].iloc[0] != cache_key(ids) or len(df) != len(ids):
        return None
    return df.sort_values("i")["wc_class"].to_numpy()


def sample(source: str, ids, lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    key = cache_key(ids)
    hit = cached(source, ids)
    if hit is not None:
        print(f"worldcover {source}: cache hit ({len(hit)} points)")
        return hit
    import ee
    ee.Initialize(project=os.environ["EE_PROJECT"])
    img = ee.ImageCollection(ASSET).first().select(BAND)

    WORK.mkdir(parents=True, exist_ok=True)
    partial = WORK / f"worldcover_{source}.partial.parquet"
    done: dict[int, int] = {}
    if partial.exists():
        p = pd.read_parquet(partial)
        if len(p) and p["key"].iloc[0] == key:
            done = dict(zip(p["i"].tolist(), p["wc_class"].tolist()))
            print(f"worldcover {source}: resuming, {len(done)} points cached")

    n = len(ids)
    starts = [s for s in range(0, n, CHUNK) if s not in done]
    t0 = time.time()
    for k, s in enumerate(starts, 1):
        idx = range(s, min(s + CHUNK, n))
        fc = ee.FeatureCollection([
            ee.Feature(ee.Geometry.Point([float(lon[i]), float(lat[i])]), {"i": i}) for i in idx])
        for attempt in range(1, 4):
            try:
                res = img.reduceRegions(collection=fc, reducer=ee.Reducer.first(), scale=10).getInfo()
                vals = {f["properties"]["i"]: f["properties"].get("first") for f in res["features"]}
                break
            except Exception as e:
                print(f"worldcover {source}: chunk {s} attempt {attempt} failed: {str(e)[:160]}", flush=True)
                if attempt == 3:
                    raise WorldCoverStop(f"chunk starting {s} failed after 3 attempts") from e
                time.sleep(5 * attempt)
        missing = [i for i in idx if vals.get(i) is None]
        if missing:
            raise WorldCoverStop(f"chunk {s}: {len(missing)} points returned no class (first i={missing[0]})")
        done.update({i: int(vals[i]) for i in idx})
        if k % 10 == 0 or k == len(starts):
            pd.DataFrame({"i": list(done), "wc_class": list(done.values()), "key": key}).to_parquet(partial)
            print(f"worldcover {source}: {len(done)}/{n} points, {time.time() - t0:.0f}s", flush=True)

    out = pd.DataFrame({"i": np.arange(n), "wc_class": [done[i] for i in range(n)], "key": key})
    out.to_parquet(WORK / f"worldcover_{source}.parquet")
    partial.unlink(missing_ok=True)
    return out["wc_class"].to_numpy()
