"""Write viewer/data/world/countries.json: [[iso3, name, continent], ...] for the country search.

Source: geoBoundaries (gbOpen) ADM0 metadata. County boundaries for each country are
fetched by the browser from geoBoundaries when a country is picked.
"""
import json
import sys
from pathlib import Path

import requests

OUT = Path(__file__).resolve().parents[1] / "viewer" / "data" / "world" / "countries.json"


def main():
    r = requests.get("https://www.geoboundaries.org/api/current/gbOpen/ALL/ADM0/", timeout=120)
    r.raise_for_status()
    rows = sorted({(m["boundaryISO"], m["boundaryName"], m.get("Continent") or "") for m in r.json()}, key=lambda t: t[1])
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps([list(t) for t in rows], ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"countries: {len(rows)} written to {OUT}")


if __name__ == "__main__":
    sys.exit(main())
