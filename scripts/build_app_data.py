"""Build the explorer app data (viewer/data/app/).

- Merges candidates from both footprint sources into one set. A Microsoft
  candidate that overlaps a Google candidate by more than 5% of the smaller
  area is the same building (real sheds do not overlap) and is dropped.
- Re-groups the merged set with the frozen 60 m rule and tier rules.
- Scores spread risk for each structure from layout only: neighbours within
  3/10 km, barn area within 3 km, sheds on the same site, nearest-neighbour
  distance and the barn's own size. This is a layout-based risk estimate,
  not observed disease. Each factor's percentile is stored so the card can
  explain the level.
- Infers a likely housing type (poultry, pig, unclear) from the shed shape and
  writes a dated table of outbreak records for the diseases that type carries.
- Builds 3D barn geometry: walls from the real footprint, plus a stepped
  gable roof from the minimum rotated rectangle.
- Fetches IBGE boundaries (states, Parana counties) and the county list for search.
"""
from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import requests
import shapely
from scipy.spatial import cKDTree
from shapely.geometry import Polygon, shape

from farmfinder.candidates import cluster_and_tier
from farmfinder.geometry import ROOT, load_config, project_geoms, to_wgs84

WORK = ROOT / "data" / "work"
OUT = ROOT / "viewer" / "data" / "app"
IBGE = "https://servicodados.ibge.gov.br/api"
WEIGHTS = {"n3": 0.25, "n10": 0.15, "area3": 0.15, "group": 0.15, "close": 0.15, "size": 0.15}
# Public outbreak records used on the cards. Coordinates are the municipal seats.
OUTBREAKS = [
    {"disease": "hpai", "place": "Antonina, PR (Paraná coast)", "lat": -25.43, "lon": -48.71, "date": "June 2023",
     "what": "H5N1 in wild seabirds, the first record in Paraná",
     "source": "https://www.adapar.pr.gov.br/Noticia/Parana-registra-primeiro-caso-de-gripe-aviaria-e-Governo-reforca-protocolo-de-contencao-0"},
    {"disease": "hpai", "place": "Montenegro, RS", "lat": -29.69, "lon": -51.46, "date": "May 2025",
     "what": "H5N1 on a commercial breeder farm, the first commercial case in Brazil",
     "source": "https://www.gov.br/agricultura/en/news/ministry-of-agriculture-and-livestock-confirms-first-case-of-avian-influenza-in-a-commercial-poultry-farm-in-brazil"},
    {"disease": "nd", "place": "Anta Gorda, RS", "lat": -28.97, "lon": -52.00, "date": "July 2024",
     "what": "Newcastle disease on a commercial broiler farm, the first in Brazil since 2006",
     "source": "https://www.estado.rs.gov.br/estado-confirma-foco-de-doenca-de-newcastle-que-afeta-aves-domesticas-e-silvestres"},
    {"disease": "csf", "place": "São José do Divino, PI", "lat": -3.81, "lon": -41.83, "date": "April 2024",
     "what": "Classical swine fever outside the free zone, in the north-east",
     "source": "https://www.3tres3.com/en/latest_swine_news/three-classical-swine-fever-outbreaks-confirmed-in-piaui-brazil_20283/"},
    {"disease": "asf", "place": "Hispaniola (Dominican Republic and Haiti)", "lat": 18.9, "lon": -70.5, "date": "since 2021",
     "what": "African swine fever, active in the Americas. Brazil has been free since 1984",
     "source": "https://www.woah.org/en/disease/african-swine-fever/"},
]
LEVELS = [(75, "Severe"), (55, "High"), (35, "Moderate"), (0, "Low")]
ROOF_STEPS = 5
ROOF_PITCH_DEG = 18


def merge_sources(cfg):
    g = gpd.read_file(WORK / "candidates_google.gpkg")
    m = gpd.read_file(WORK / "candidates_microsoft.gpkg")
    tree = shapely.STRtree(g.geometry.to_numpy())
    dup = np.zeros(len(m), dtype=bool)
    for i, geom in enumerate(m.geometry):
        for j in tree.query(geom, predicate="intersects"):
            gg = g.geometry.iloc[j]
            if geom.intersection(gg).area > 0.05 * min(geom.area, gg.area):
                dup[i] = True
                break
    print(f"merge: google {len(g)}, microsoft {len(m)}, microsoft duplicates dropped {int(dup.sum())}")
    keep = ["id", "area_m2", "width_m", "length_m", "aspect_ratio", "orientation_deg", "x_m", "y_m", "geometry"]
    both = pd.concat([g[keep], m.loc[~dup, keep]], ignore_index=True)
    both["id"] = ["s" + i[2:] for i in both["id"]]  # one id space, no source prefix
    both = cluster_and_tier(pd.DataFrame(both), "google", cfg)
    both["cluster_id"] = ["grp_" + c[4:] for c in both["cluster_id"]]
    print(f"merge: {len(both)} structures, {both['cluster_id'].nunique()} groups")
    return both, int(dup.sum())


def pct_rank(v):
    v = np.asarray(v, dtype=float)
    order = v.argsort(kind="mergesort")
    r = np.empty(len(v))
    r[order] = np.arange(len(v))
    # ties share the mean rank
    s = pd.Series(r).groupby(v).transform("mean").to_numpy()
    return s / max(1, len(v) - 1)


def score(df):
    pts = df[["x_m", "y_m"]].to_numpy()
    tree = cKDTree(pts)
    area = df["area_m2"].to_numpy()
    n1 = tree.query_ball_point(pts, 1000, return_length=True) - 1
    n3 = tree.query_ball_point(pts, 3000, return_length=True) - 1
    n10 = tree.query_ball_point(pts, 10000, return_length=True) - 1
    area3 = np.array([area[idx].sum() - area[i] for i, idx in enumerate(tree.query_ball_point(pts, 3000))])
    d, _ = tree.query(pts, k=2)
    nearest = d[:, 1]
    gsize = df.groupby("cluster_id")["id"].transform("count").to_numpy()
    parts = {"n3": pct_rank(n3), "n10": pct_rank(n10), "area3": pct_rank(area3),
             "group": pct_rank(gsize), "close": pct_rank(-nearest), "size": pct_rank(area)}
    s = np.round(sum(WEIGHTS[k] * parts[k] for k in WEIGHTS) * 100, 1)  # level from the shown score
    df = df.copy()
    df["n1"], df["n3"], df["n10"], df["area3"] = n1, n3, n10, area3
    df["nearest_m"], df["group_size"], df["score"] = nearest, gsize, s
    df["level"] = [next(lbl for cut, lbl in LEVELS if v >= cut) for v in s]
    df["pct"] = [{k: round(float(parts[k][i]), 3) for k in WEIGHTS} for i in range(len(df))]
    df["score_pct"] = np.round(pct_rank(s), 3)
    df["housing"] = [housing(w, l) for w, l in zip(df["width_m"], df["length_m"])]
    return df


def housing(width, length):
    """Likely use from shed shape. Brazilian broiler and layer houses are long
    (about 100-150 m) and 12-16 m wide; pig finishing and nursery barns are
    usually shorter. Sheds wider than 18 m could be several things."""
    if width > 18:
        return "unclear"
    return "poultry" if length >= 90 else "pig"


def roof_bands(geom_5880, width, length, orient, wall_h):
    """Stepped gable roof: nested strips along the long axis, rising to the ridge."""
    c = geom_5880.minimum_rotated_rectangle.centroid
    a = math.radians(orient)
    ux, uy = math.cos(a), math.sin(a)          # long axis
    vx, vy = -uy, ux                           # short axis
    rise = (width / 2) * math.tan(math.radians(ROOF_PITCH_DEG))
    bands = []
    for i in range(ROOF_STEPS):
        hw = (width / 2) * (1 - i / ROOF_STEPS)
        hl = length / 2
        pts = [(c.x + sx * hl * ux + sy * hw * vx, c.y + sx * hl * uy + sy * hw * vy)
               for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
        base = wall_h + rise * i / ROOF_STEPS
        bands.append((Polygon(pts), base, wall_h + rise * (i + 1) / ROOF_STEPS))
    return bands


def get(url):
    r = requests.get(url, timeout=120)
    r.raise_for_status()
    return r.json()


def boundaries():
    munis = get(f"{IBGE}/v1/localidades/municipios?view=nivelado")
    names = {str(m["municipio-id"]): (m["municipio-nome"], m["UF-sigla"]) for m in munis}
    ufs = {str(m["UF-id"]): (m["UF-nome"], m["UF-sigla"]) for m in munis}
    search = [[int(k), v[0], v[1]] for k, v in sorted(names.items(), key=lambda kv: kv[1])]
    states = get(f"{IBGE}/v3/malhas/paises/BR?formato=application/vnd.geo%2Bjson&intrarregiao=UF&qualidade=minima")
    for f in states["features"]:
        n, s = ufs.get(f["properties"]["codarea"], ("", ""))
        f["properties"] = {"id": f["properties"]["codarea"], "name": n, "uf": s}
    pr = get(f"{IBGE}/v3/malhas/estados/41?formato=application/vnd.geo%2Bjson&intrarregiao=municipio&qualidade=intermediaria")
    for f in pr["features"]:
        n, s = names.get(f["properties"]["codarea"], ("", ""))
        f["properties"] = {"id": f["properties"]["codarea"], "name": n, "uf": s}
    print(f"ibge: {len(search)} counties for search, {len(states['features'])} states, "
          f"{len(pr['features'])} Parana counties")
    return search, states, pr


def main():
    cfg = load_config()
    df, n_dup = merge_sources(cfg)
    df = score(df)
    lon, lat = to_wgs84(df["x_m"].to_numpy(), df["y_m"].to_numpy())
    df["lon"], df["lat"] = lon, lat

    search, states, pr = boundaries()
    pr_geoms = [shape(f["geometry"]) for f in pr["features"]]
    tree = shapely.STRtree(pr_geoms)
    county = []
    for x, y in zip(lon, lat):
        hit = [j for j in tree.query(shapely.Point(x, y), predicate="within")]
        county.append(pr["features"][hit[0]]["properties"] if hit else None)
    miss = sum(c is None for c in county)
    if miss:
        print(f"county: {miss} structures not inside any Parana county polygon (left without county)")
    df["county_id"] = [c["id"] if c else None for c in county]
    df["county"] = [f"{c['name']}, {c['uf']}" if c else None for c in county]

    walls, roofs, points = [], [], []
    wgs = project_geoms(df.geometry.to_numpy(), to="EPSG:4326")
    for i, r in enumerate(df.itertuples()):
        wall_h = round(2.6 + 0.12 * r.width_m, 2)
        props = {
            "id": r.id, "level": r.level, "score": round(float(r.score), 1),
            "county": r.county, "county_id": r.county_id, "group_id": r.cluster_id,
            "group_size": int(r.group_size), "pattern": {"A": "Uniform row", "B": "Small group", "other": "Mixed group"}[r.tier],
            "area_m2": round(float(r.area_m2)), "length_m": round(float(r.length_m), 1),
            "width_m": round(float(r.width_m), 1), "orientation_deg": round(float(r.orientation_deg), 1),
            "n1": int(r.n1), "n3": int(r.n3), "n10": int(r.n10), "area3_m2": round(float(r.area3)),
            "nearest_m": round(float(r.nearest_m)), "lat": round(float(r.lat), 6), "lon": round(float(r.lon), 6),
            "x_m": round(float(r.x_m), 2), "y_m": round(float(r.y_m), 2),
            "pct": r.pct, "score_pct": float(r.score_pct), "housing": r.housing,
        }
        points.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [props["lon"], props["lat"]]},
                       "properties": props})
        walls.append({"type": "Feature", "id": i, "geometry": shapely.geometry.mapping(shapely.set_precision(wgs[i], 1e-7)),
                      "properties": {"id": r.id, "level": r.level, "h": wall_h}})
        for band, b0, b1 in roof_bands(r.geometry, r.width_m, r.length_m, r.orientation_deg, wall_h):
            bw = project_geoms([band], to="EPSG:4326")[0]
            roofs.append({"type": "Feature", "geometry": shapely.geometry.mapping(shapely.set_precision(bw, 1e-7)),
                          "properties": {"id": r.id, "level": r.level, "b": round(b0, 2), "h": round(b1, 2)}})

    counties = {}
    for p in (f["properties"] for f in points):
        if not p["county_id"]:
            continue
        c = counties.setdefault(p["county_id"], {"name": p["county"], "count": 0,
                                                  "levels": {k: 0 for k in ("Severe", "High", "Moderate", "Low")}})
        c["count"] += 1
        c["levels"][p["level"]] += 1
    b = cfg["box_wgs84"]
    meta = {"structures": len(points), "groups": int(df["cluster_id"].nunique()),
            "duplicates_merged": n_dup, "levels": df["level"].value_counts().to_dict(),
            "analysed_area": [[b["west"], b["south"]], [b["east"], b["north"]]],
            "weights": WEIGHTS, "level_cuts": {lbl: cut for cut, lbl in LEVELS},
            "housing": df["housing"].value_counts().to_dict(), "outbreaks": OUTBREAKS}

    OUT.mkdir(parents=True, exist_ok=True)
    dump = lambda name, obj: (OUT / name).write_text(json.dumps(obj, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
    dump("structures.geojson", {"type": "FeatureCollection", "features": points})
    dump("walls.geojson", {"type": "FeatureCollection", "features": walls})
    dump("roofs.geojson", {"type": "FeatureCollection", "features": roofs})
    dump("counties_analysed.json", counties)
    dump("municipios.json", search)
    dump("br_states.geojson", states)
    dump("pr_counties.geojson", pr)
    dump("meta.json", meta)
    print(f"app data: {len(points)} structures, levels {meta['levels']}, {len(counties)} counties with structures")


if __name__ == "__main__":
    sys.exit(main())
