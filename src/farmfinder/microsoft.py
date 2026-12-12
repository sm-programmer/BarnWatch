"""Microsoft GlobalML Building Footprints (Brazil) loader."""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import re
from pathlib import Path

import mercantile
import pandas as pd
import requests
from shapely.geometry import shape

from .geometry import ROOT

MANIFEST_URL = "https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv"
RAW_DIR = ROOT / "data" / "raw" / "microsoft"
EXPECTED_QUADKEYS = {"210310032", "210310033", "210310210", "210310211"}


class MicrosoftStop(RuntimeError):
    pass


def box_quadkeys(box: dict) -> set[str]:
    tiles = mercantile.tiles(box["west"], box["south"], box["east"], box["north"], zooms=9)
    return {mercantile.quadkey(t) for t in tiles}


def manifest_rows(box: dict) -> tuple[pd.DataFrame, dict]:
    r = requests.get(MANIFEST_URL, timeout=120)
    if r.status_code != 200:
        raise MicrosoftStop(f"manifest HTTP {r.status_code}: {MANIFEST_URL}")
    df = pd.read_csv(io.StringIO(r.text), dtype=str)
    need = {"Location", "QuadKey", "Url"}
    if not need <= set(df.columns):
        raise MicrosoftStop(f"manifest columns {list(df.columns)} lack {sorted(need - set(df.columns))}")
    qks = box_quadkeys(box)
    if qks != EXPECTED_QUADKEYS:
        print(f"microsoft NOTE quadkeys differ from expected: got {sorted(qks)}")
    sel = df[(df["Location"] == "Brazil") & (df["QuadKey"].isin(qks))].copy()
    missing = qks - set(sel["QuadKey"])
    if missing:
        raise MicrosoftStop(f"manifest has no Brazil rows for quadkeys {sorted(missing)}")
    rel = sorted({m.group(1) for u in sel["Url"] if (m := re.search(r"/(\d{4}-\d{2}-\d{2})/", u))})
    up = sorted(set(sel["UploadDate"])) if "UploadDate" in sel else []
    info = {"manifest_url": MANIFEST_URL, "quadkeys": sorted(qks),
            "release": ",".join(rel), "upload_date": ",".join(up)}
    print(f"microsoft manifest: {len(sel)} Brazil rows, release {info['release']}, "
          f"upload {info['upload_date']}")
    return sel, info


def download(sel: pd.DataFrame, raw_dir: Path = RAW_DIR) -> list[Path]:
    raw_dir.mkdir(parents=True, exist_ok=True)
    paths = []
    for qk, url in zip(sel["QuadKey"], sel["Url"]):
        dest = raw_dir / f"{qk}.csv.gz"
        size = int(requests.head(url, timeout=60).headers.get("Content-Length", -1))
        if dest.exists() and dest.stat().st_size == size:
            print(f"microsoft {qk}: present, size matches")
        else:
            with requests.get(url, stream=True, timeout=300) as r:
                r.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
            if size >= 0 and dest.stat().st_size != size:
                raise MicrosoftStop(f"{qk}: size {dest.stat().st_size} != Content-Length {size}")
            print(f"microsoft {qk}: downloaded {dest.stat().st_size / 1e6:.1f} MB")
        paths.append(dest)
    return paths


def load(paths: list[Path]) -> tuple[pd.DataFrame, dict]:
    """Parse every line (one GeoJSON Feature). WGS84 frame (id, confidence, geometry)."""
    ids, geoms = [], []
    for p in paths:
        with gzip.open(p, "rb") as f:
            for n, raw in enumerate(f, 1):
                raw = raw.rstrip(b"\r\n")
                if not raw:
                    continue
                try:
                    ft = json.loads(raw)
                    g = shape(ft["geometry"])
                except Exception as e:  # unparseable line: stop, never skip silently
                    raise MicrosoftStop(f"{p.name} line {n}: {type(e).__name__}: {e}") from e
                ids.append(hashlib.sha1(raw).hexdigest())
                geoms.append(g)
    df = pd.DataFrame({"id": ids, "confidence": None, "geometry": geoms})
    dup = int(df["id"].duplicated().sum())
    if dup:
        raise MicrosoftStop(f"{dup} identical raw lines give duplicate ids")
    print(f"microsoft lines parsed {len(df)}")
    return df, {"lines_parsed": len(df)}
