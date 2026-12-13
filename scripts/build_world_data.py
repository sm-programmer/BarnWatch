"""Write viewer/data/world/countries.json: [[iso3, name, continent, level, bbox], ...] for the country search.

bbox is [west, south, east, north] framing the country's main land. Parts smaller than 2% of
the largest part are left out, and a country that crosses the 180th meridian gets east > 180,
so the map can always fly to it straight away.

level is the most detailed boundary level geoBoundaries has for the country: ADM2 (counties or
districts), ADM1 (states or provinces) or ADM0 (the whole territory, for small places such as Aruba).

Source: geoBoundaries (gbOpen) ADM0 metadata. County boundaries for each country are
fetched by the browser from geoBoundaries when a country is picked.
"""
import json
import sys
from pathlib import Path

from concurrent.futures import ThreadPoolExecutor

import requests

OUT = Path(__file__).resolve().parents[1] / "viewer" / "data" / "world" / "countries.json"


def levels(lvl):
    r = requests.get(f"https://www.geoboundaries.org/api/current/gbOpen/ALL/{lvl}/", timeout=120)
    r.raise_for_status()
    return r.json()


def _boxes(geom):
    polys = [geom["coordinates"]] if geom["type"] == "Polygon" else geom["coordinates"] if geom["type"] == "MultiPolygon" else []
    out = []
    for poly in polys:
        xs = [c[0] for c in poly[0]]
        ys = [c[1] for c in poly[0]]
        out.append([min(xs), min(ys), max(xs), max(ys)])
    return out


def frame(boxes):
    area = lambda b: (b[2] - b[0]) * (b[3] - b[1])
    big = max(area(b) for b in boxes)
    keep = [b for b in boxes if area(b) >= 0.02 * big]
    union = lambda bs: [min(b[0] for b in bs), min(b[1] for b in bs), max(b[2] for b in bs), max(b[3] for b in bs)]
    u = union(keep)
    if u[2] - u[0] <= 180:
        return u
    shifted = union([[b[0] + 360, b[1], b[2] + 360, b[3]] if b[2] <= 0 else b for b in keep])
    if shifted[2] - shifted[0] <= 180:
        return shifted
    return max(keep, key=area)


def bbox(iso):
    try:
        m = requests.get(f"https://www.geoboundaries.org/api/current/gbOpen/{iso}/ADM0/", timeout=120).json()
        g = requests.get(m["simplifiedGeometryGeoJSON"], timeout=300).json()
        boxes = [b for f in g["features"] if f.get("geometry") for b in _boxes(f["geometry"])]
        return [round(v, 3) for v in frame(boxes)] if boxes else None
    except Exception as e:
        print(f"bbox {iso}: {type(e).__name__}: {e}")
        return None


def main():
    adm0 = levels("ADM0")
    has = {lvl: {m["boundaryISO"] for m in levels(lvl)} for lvl in ("ADM1", "ADM2")}
    best = lambda iso: "ADM2" if iso in has["ADM2"] else "ADM1" if iso in has["ADM1"] else "ADM0"
    rows = sorted({(m["boundaryISO"], m["boundaryName"], m.get("Continent") or "", best(m["boundaryISO"])) for m in adm0},
                  key=lambda t: t[1])
    with ThreadPoolExecutor(8) as ex:
        boxes = dict(zip([r[0] for r in rows], ex.map(bbox, [r[0] for r in rows])))
    missing = [iso for iso, b in boxes.items() if b is None]
    if missing:
        print(f"countries without a bbox (map will fly once boundaries load): {missing}")
    rows = [list(r) + [boxes[r[0]]] for r in rows]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(rows, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"countries: {len(rows)} written to {OUT}")


if __name__ == "__main__":
    sys.exit(main())
