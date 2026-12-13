"""Import one county anywhere in the world into a viewer region pack.

The user supplies an Earth Engine key (a service-account JSON key, or a project
id on a machine that has already run `earthengine authenticate`). This module:

1. Downloads building footprints inside the county from two public sources:
   Google Open Buildings v3 through Earth Engine (where it has coverage) and
   Microsoft Global ML Building Footprints from the public manifest.
2. Applies the same frozen rules as the Brazil run (config.yaml): density
   exclusion over all footprints, barn-like shape, built-up land-cover
   exclusion, 60 m groups and tiers. Maths run in the county's UTM zone.
3. Merges the two sources (same 5% overlap rule as the Brazil app), scores
   threat levels and builds 3D barn geometry with the Brazil app's functions.
4. Writes viewer/data/regions/<key>/ and updates viewer/data/regions/index.json.

Differences from the Brazil pipeline, all reported in the pack's meta.json:
- Density for Google footprints counts building centroids computed in Earth
  Engine (the Brazil run used point-on-surface anchors of local polygons).
- Land cover is sampled only for footprints that pass the shape and density
  rules, because only those can become candidates. Final candidates are the
  same; the built-up removal count covers only those footprints.
- Google footprints are limited to confidence >= MIN_CONFIDENCE.
- Invalid footprint geometries are skipped and counted, not repaired.

The key is never written to disk or printed.
"""
from __future__ import annotations

import csv
import gzip
import hashlib
import importlib.util
import io
import json
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import mercantile
import numpy as np
import pandas as pd
import requests
import shapely
import shapely.prepared
from pyproj import Transformer
from scipy.spatial import cKDTree
from shapely.geometry import mapping, shape

from .candidates import cluster_and_tier, measure_frame
from .geometry import ROOT, load_config
from .microsoft import MANIFEST_URL

GOOGLE_ASSET = "GOOGLE/Research/open-buildings/v3/polygons"
WORLDCOVER_ASSET = "ESA/WorldCover/v200"
MIN_CONFIDENCE = 0.70
MAX_AREA_KM2 = 25000
MAX_GOOGLE_BUILDINGS = 2_000_000
REGIONS = ROOT / "viewer" / "data" / "regions"
RAW = ROOT / "data" / "raw" / "regions"


class ImportStop(RuntimeError):
    """A clear, user-facing reason the import cannot continue."""


def _app_module():
    """The Brazil app build script, for its scoring, roof and housing functions."""
    spec = importlib.util.spec_from_file_location("build_app_data", ROOT / "scripts" / "build_app_data.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def utm_crs(lon: float, lat: float) -> str:
    zone = min(60, int((lon + 180) // 6) + 1)
    return f"EPSG:{(32600 if lat >= 0 else 32700) + zone}"


def region_key(iso3: str, region_id: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "_", f"{iso3}-{region_id}")[:80]


def _project(geoms, t: Transformer):
    return shapely.transform(np.asarray(geoms, dtype=object), lambda xy: np.column_stack(t.transform(xy[:, 0], xy[:, 1])))


# ---------------------------------------------------------------- Earth Engine

def ee_init(key: dict):
    """key: {"project": str|None, "service_account": dict|None}. Returns the ee module."""
    import ee
    sa = key.get("service_account")
    try:
        if sa:
            if sa.get("type") != "service_account" or "client_email" not in sa or "private_key" not in sa:
                raise ImportStop("The key file is not a Google Cloud service-account JSON key.")
            creds = ee.ServiceAccountCredentials(sa["client_email"], key_data=json.dumps(sa))
            ee.Initialize(creds, project=key.get("project") or sa.get("project_id"))
        else:
            if not key.get("project"):
                raise ImportStop("Give a key file or a Google Cloud project id.")
            ee.Initialize(project=key["project"])
        ee.Number(1).getInfo()
    except ImportStop:
        raise
    except Exception as e:
        raise ImportStop(f"Earth Engine refused the key: {str(e)[:300]}") from e
    return ee


def _download(url: str, timeout=900) -> bytes:
    r = requests.get(url, timeout=timeout)
    if r.status_code != 200:
        raise ImportStop(f"Download failed with HTTP {r.status_code}: {r.text[:200]}")
    return r.content


def google_footprints(ee, region_wgs, log):
    """Returns (all centroids lon/lat array, barn-sized polygons [(id, geom)])."""
    geom = ee.Geometry(mapping(region_wgs))
    fc = ee.FeatureCollection(GOOGLE_ASSET).filterBounds(geom).filter(ee.Filter.gte("confidence", MIN_CONFIDENCE))
    n = fc.size().getInfo()
    log(f"Google buildings in the county area: {n:,}")
    if n == 0:
        return np.empty((0, 2)), []
    if n > MAX_GOOGLE_BUILDINGS:
        raise ImportStop(f"{n:,} buildings is too many for one import. Pick a smaller county.")
    pts = fc.map(lambda f: ee.Feature(None, {"c": f.geometry().centroid(1).coordinates()}))
    log("Downloading building positions...")
    raw = _download(pts.getDownloadURL(filetype="CSV", selectors=["c"])).decode("utf-8")
    xy = [json.loads(r["c"]) for r in csv.DictReader(io.StringIO(raw))]
    lonlat = np.array(xy, dtype=float).reshape(-1, 2)
    # area_in_meters is Google's own estimate; keep a margin around the frozen 600-4000 m2 band
    big = fc.filter(ee.Filter.rangeContains("area_in_meters", 450, 5500))
    log("Downloading barn-sized outlines...")
    gj = json.loads(_download(big.getDownloadURL(filetype="GEOJSON", selectors=["full_plus_code", ".geo"])))
    feats = gj.get("features", [])
    missing = sum(1 for f in feats if not f.get("geometry"))
    if missing:
        raise ImportStop(f"Earth Engine returned {missing} of {len(feats)} building outlines without a shape.")
    polys = [((f.get("properties") or {}).get("full_plus_code") or hashlib.sha1(json.dumps(f["geometry"]).encode()).hexdigest(),
              shape(f["geometry"])) for f in feats]
    log(f"Google: {len(lonlat):,} positions, {len(polys):,} barn-sized outlines")
    return lonlat, polys


def microsoft_footprints(region_wgs, key, log):
    """Returns list of (id, geom) for every footprint whose bbox meets the county bbox."""
    w, s, e, n = region_wgs.bounds
    qks = {mercantile.quadkey(t) for t in mercantile.tiles(w, s, e, n, zooms=9)}
    df = pd.read_csv(io.StringIO(requests.get(MANIFEST_URL, timeout=120).text), dtype=str)
    sel = df[df["QuadKey"].isin(qks)].drop_duplicates("Url")
    log(f"Microsoft tiles over the county: {len(sel)}")
    out_dir = RAW / key
    out_dir.mkdir(parents=True, exist_ok=True)
    prepared = shapely.prepared.prep(shapely.box(w, s, e, n))
    out, seen = [], set()
    for qk, loc, url in zip(sel["QuadKey"], sel["Location"], sel["Url"]):
        dest = out_dir / f"{re.sub(r'[^A-Za-z0-9]', '_', loc)}_{qk}.csv.gz"
        if not dest.exists():
            log(f"Downloading Microsoft tile {qk} ({loc})...")
            with requests.get(url, stream=True, timeout=600) as r:
                r.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
        with gzip.open(dest, "rb") as f:
            for raw in f:
                raw = raw.rstrip(b"\r\n")
                if not raw:
                    continue
                ft = json.loads(raw)
                c = ft["geometry"]["coordinates"][0][0]
                if not (w - 0.01 <= c[0] <= e + 0.01 and s - 0.01 <= c[1] <= n + 0.01):
                    continue
                g = shape(ft["geometry"])
                if not prepared.intersects(g):
                    continue
                h = hashlib.sha1(raw).hexdigest()
                if h not in seen:
                    seen.add(h)
                    out.append((h, g))
    log(f"Microsoft: {len(out):,} footprints near the county")
    return out


def worldcover_sampler(ee, log):
    img = ee.ImageCollection(WORLDCOVER_ASSET).first().select("Map")

    def sample(lon, lat):
        vals = np.zeros(len(lon), dtype=int)
        for s in range(0, len(lon), 500):
            idx = range(s, min(s + 500, len(lon)))
            fc = ee.FeatureCollection([ee.Feature(ee.Geometry.Point([float(lon[i]), float(lat[i])]), {"i": i}) for i in idx])
            res = img.reduceRegions(collection=fc, reducer=ee.Reducer.first(), scale=10).getInfo()
            got = {f["properties"]["i"]: f["properties"].get("first") for f in res["features"]}
            for i in idx:
                vals[i] = -1 if got.get(i) is None else int(got[i])
        log(f"Land cover sampled at {len(lon):,} points")
        return vals
    return sample


# ---------------------------------------------------------------- frozen rules

def source_candidates(polys, all_xy, region_m, fwd, inv, cfg, source, wc_sample, log):
    """Apply the frozen rules to one source. polys: [(id, wgs84 geom)]; all_xy: metric
    positions of ALL footprints of the source in the county (for density)."""
    if not polys:
        return pd.DataFrame(columns=["id", "geometry"]), {"footprints": 0, "candidates": 0}
    ids = np.array([p[0] for p in polys], dtype=object)
    g = _project([p[1] for p in polys], fwd)
    ok = shapely.is_valid(g) & ~shapely.is_empty(g)
    bad = int((~ok).sum())
    g, ids = g[ok], ids[ok]
    clipped = shapely.intersection(g, region_m)
    keep = ~shapely.is_empty(clipped) & (shapely.area(clipped) > 0)
    fp = measure_frame(pd.DataFrame({"id": ids[keep], "geometry": clipped[keep]}))
    ex, bl = cfg["exclude"], cfg["barn_like"]
    tree = cKDTree(all_xy) if len(all_xy) else None
    pts = np.column_stack([fp["ax"], fp["ay"]])
    counts = tree.query_ball_point(pts, r=ex["density_radius_m"], return_length=True) if tree else np.ones(len(fp))
    dens = np.asarray(counts) / (np.pi * (ex["density_radius_m"] / 1000.0) ** 2)
    barn = (fp["area_m2"].between(*bl["area_m2"]) & (fp["aspect_ratio"] >= bl["aspect_ratio_min"])
            & fp["width_m"].between(*bl["width_m"])).to_numpy()
    dense = dens > ex["density_per_km2_gt"]
    pre = fp[barn & ~dense].copy()
    if len(pre):
        lon, lat = inv.transform(pre["ax"].to_numpy(), pre["ay"].to_numpy())
        wc = wc_sample(np.asarray(lon), np.asarray(lat))
        builtup = wc == ex["worldcover_class"]
        nodata = int((wc < 0).sum())
        cand = pre[~builtup].copy()
    else:
        builtup, nodata, cand = np.zeros(0, bool), 0, pre
    cand["id"] = [("g_" if source == "google" else "m_") + hashlib.sha1(str(i).encode()).hexdigest()[:10] for i in cand["id"]]
    cand = cluster_and_tier(cand, source, cfg)
    c = {"footprints": int(len(fp)), "skipped_invalid_geometry": bad, "barn_shaped": int(barn.sum()),
         "removed_density": int((barn & dense).sum()), "removed_builtup": int(builtup.sum()),
         "landcover_no_data": nodata, "candidates": int(len(cand))}
    log(f"{source}: {c['footprints']:,} footprints, {c['barn_shaped']:,} barn-shaped, "
        f"{c['removed_density']} in dense areas, {c['removed_builtup']} on built-up land, {c['candidates']} candidates")
    return cand, c


def merge(g, m, cfg):
    if len(g) and len(m):
        tree = shapely.STRtree(g.geometry.to_numpy())
        dup = np.zeros(len(m), dtype=bool)
        for i, geom in enumerate(m.geometry):
            for j in tree.query(geom, predicate="intersects"):
                gg = g.geometry.iloc[j]
                if geom.intersection(gg).area > 0.05 * min(geom.area, gg.area):
                    dup[i] = True
                    break
    else:
        dup = np.zeros(len(m), dtype=bool)
    keep = ["id", "area_m2", "width_m", "length_m", "aspect_ratio", "orientation_deg", "x_m", "y_m", "geometry"]
    parts = [d[keep] for d in (g, m.loc[~dup]) if len(d)]
    if not parts:
        return pd.DataFrame(columns=keep + ["cluster_id", "tier"]), int(dup.sum())
    both = pd.concat(parts, ignore_index=True)
    both["id"] = ["s" + i[2:] for i in both["id"]]
    both = cluster_and_tier(both, "google", cfg)
    both["cluster_id"] = ["grp_" + c[4:] for c in both["cluster_id"]]
    return both, int(dup.sum())


# ---------------------------------------------------------------- pack

def build_pack(df, region_wgs, info, fwd, inv, app, counts, n_dup):
    """Score and write a region pack. Returns its index entry."""
    key, iso3, country, name = info["key"], info["iso3"], info["country"], info["name"]
    out = REGIONS / key
    out.mkdir(parents=True, exist_ok=True)
    points, walls, roofs = [], [], []
    levels = {k: 0 for k in ("Severe", "High", "Moderate", "Low")}
    if len(df):
        df = app.score(df.reset_index(drop=True))
        lon, lat = inv.transform(df["x_m"].to_numpy(), df["y_m"].to_numpy())
        wgs = _project(df.geometry.to_numpy(), inv)
        for i, r in enumerate(df.itertuples()):
            wall_h = round(2.6 + 0.12 * r.width_m, 2)
            nearest = float(r.nearest_m) if np.isfinite(r.nearest_m) else 99999.0
            props = {
                "id": f"{key}:{r.id}", "level": r.level, "score": round(float(r.score), 1),
                "county": f"{name}, {country}", "county_id": key, "country": iso3, "group_id": f"{key}:{r.cluster_id}",
                "group_size": int(r.group_size), "pattern": {"A": "Uniform row", "B": "Small group", "other": "Mixed group"}[r.tier],
                "area_m2": round(float(r.area_m2)), "length_m": round(float(r.length_m), 1), "width_m": round(float(r.width_m), 1),
                "orientation_deg": round(float(r.orientation_deg), 1), "n1": int(r.n1), "n3": int(r.n3), "n10": int(r.n10),
                "area3_m2": round(float(r.area3)), "nearest_m": round(nearest), "lat": round(float(lat[i]), 6),
                "lon": round(float(lon[i]), 6), "x_m": round(float(r.x_m), 2), "y_m": round(float(r.y_m), 2),
                "crs": info["crs"], "pct": r.pct, "score_pct": float(r.score_pct), "housing": r.housing,
            }
            levels[r.level] += 1
            points.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [props["lon"], props["lat"]]}, "properties": props})
            walls.append({"type": "Feature", "geometry": mapping(shapely.set_precision(wgs[i], 1e-7)),
                          "properties": {"id": props["id"], "level": r.level, "h": wall_h}})
            for band, b0, b1 in app.roof_bands(r.geometry, r.width_m, r.length_m, r.orientation_deg, wall_h):
                roofs.append({"type": "Feature", "geometry": mapping(shapely.set_precision(_project([band], inv)[0], 1e-7)),
                              "properties": {"id": props["id"], "level": r.level, "b": round(b0, 2), "h": round(b1, 2)}})
    meta = {"key": key, "iso3": iso3, "country": country, "name": name, "region_id": info["region_id"],
            "crs": info["crs"], "structures": len(points), "levels": levels, "duplicates_merged": n_dup,
            "weights": app.WEIGHTS, "level_cuts": {lbl: cut for cut, lbl in app.LEVELS}, "sources": counts,
            "bbox": [round(v, 6) for v in region_wgs.bounds], "area_km2": round(info["area_km2"], 1),
            "created": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "notes": ["Ranks and threat levels are relative to the barns in this county only.",
                      f"Google footprints limited to confidence >= {MIN_CONFIDENCE}.",
                      "Land cover sampled only for barn-shaped footprints outside dense areas."]}
    dump = lambda n, o: (out / n).write_text(json.dumps(o, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    dump("structures.geojson", {"type": "FeatureCollection", "features": points})
    dump("walls.geojson", {"type": "FeatureCollection", "features": walls})
    dump("roofs.geojson", {"type": "FeatureCollection", "features": roofs})
    dump("boundary.geojson", {"type": "FeatureCollection", "features": [
        {"type": "Feature", "geometry": mapping(region_wgs), "properties": {"id": key, "name": name}}]})
    dump("meta.json", meta)
    entry = {k: meta[k] for k in ("key", "iso3", "country", "name", "region_id", "structures", "levels", "bbox", "created")}
    index_path = REGIONS / "index.json"
    idx = json.loads(index_path.read_text(encoding="utf-8")) if index_path.exists() else []
    idx = [e for e in idx if e["key"] != key] + [entry]
    tmp = index_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(idx, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(index_path)
    return entry


def run_import(req: dict, log=print, ee_mod=None, google=None, microsoft=None, wc_sample=None) -> dict:
    """req: {iso3, country, region_id, name, geometry (GeoJSON, WGS84), key}.
    The source hooks exist for tests; by default they use Earth Engine and the manifest."""
    t0 = time.time()
    cfg = load_config()
    region = shape(req["geometry"])
    if region.geom_type not in ("Polygon", "MultiPolygon") or region.is_empty:
        raise ImportStop("The county boundary is not a polygon.")
    if not region.is_valid:
        region = shapely.make_valid(region)  # boundary only, never footprints
    c = region.centroid
    crs = utm_crs(c.x, c.y)
    fwd = Transformer.from_crs("EPSG:4326", crs, always_xy=True)
    inv = Transformer.from_crs(crs, "EPSG:4326", always_xy=True)
    region_m = _project([region], fwd)[0]
    area_km2 = region_m.area / 1e6
    if area_km2 > MAX_AREA_KM2:
        raise ImportStop(f"The county covers {area_km2:,.0f} km². Imports are limited to {MAX_AREA_KM2:,} km².")
    key = region_key(req["iso3"], str(req["region_id"]))
    info = {"key": key, "iso3": req["iso3"], "country": req["country"], "name": req["name"],
            "region_id": str(req["region_id"]), "crs": crs, "area_km2": area_km2}
    log(f"Importing {req['name']}, {req['country']} ({area_km2:,.0f} km², {crs})")

    if google is None or wc_sample is None:
        ee = ee_mod or ee_init(req.get("key") or {})
        log("Earth Engine key accepted")
        google = google or (lambda: google_footprints(ee, region, log))
        wc_sample = wc_sample or worldcover_sampler(ee, log)
    microsoft = microsoft or (lambda: microsoft_footprints(region, key, log))

    g_lonlat, g_polys = google()
    g_xy = np.column_stack(fwd.transform(g_lonlat[:, 0], g_lonlat[:, 1])) if len(g_lonlat) else np.empty((0, 2))
    m_polys = microsoft()
    m_xy = np.empty((0, 2))
    if m_polys:
        mg = _project([p[1] for p in m_polys], fwd)
        okm = shapely.is_valid(mg) & ~shapely.is_empty(mg)
        inside = np.zeros(len(mg), dtype=bool)
        inside[okm] = shapely.intersects(mg[okm], region_m)
        anchors = shapely.point_on_surface(mg[inside])
        m_xy = np.column_stack([shapely.get_x(anchors), shapely.get_y(anchors)])
    gc, gcount = source_candidates(g_polys, g_xy, region_m, fwd, inv, cfg, "google", wc_sample, log)
    mc, mcount = source_candidates(m_polys, m_xy, region_m, fwd, inv, cfg, "microsoft", wc_sample, log)
    df, n_dup = merge(gc, mc, cfg)
    log(f"Merged: {len(df)} structures ({n_dup} duplicates between sources removed)")
    entry = build_pack(df, region, info, fwd, inv, _app_module(), {"google": gcount, "microsoft": mcount}, n_dup)
    log(f"Done in {time.time() - t0:.0f} s: {entry['structures']} structures written")
    return entry
