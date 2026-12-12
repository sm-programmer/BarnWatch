"""Serve viewer/ and fetch every file the page loads; expect HTTP 200."""
import re
import subprocess
import sys
import time
import urllib.request

import pytest

from conftest import ROOT, real_or_skip

PORT = 8799


@pytest.fixture(scope="module")
def server():
    p = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
                         cwd=ROOT / "viewer", stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/", timeout=1)
            break
        except OSError:
            time.sleep(0.1)
    yield f"http://127.0.0.1:{PORT}/"
    p.terminate()


def status(url):
    with urllib.request.urlopen(url, timeout=5) as r:
        return r.status


def test_page_assets(server):
    html = (ROOT / "viewer/index.html").read_text()
    refs = re.findall(r'(?:src|href)="([^"?#][^"]*\.(?:js|css))"', html)
    assert {"vendor/maplibre-gl.js", "vendor/maplibre-gl.css", "vendor/proj4.js", "query.js", "format.js", "app.js", "style.css"} <= set(refs)
    for ref in ["", *refs]:
        assert status(server + ref) == 200, ref


def test_data_files(server):
    real_or_skip()
    for ref in ["data/summary.json", "data/INTEGRITY.json", "data/public/grid.json",
                "data/restricted/candidates_google.geojson", "data/restricted/candidates_microsoft.geojson",
                *[f"data/app/{f}" for f in ("structures.geojson", "walls.geojson", "roofs.geojson", "meta.json",
                  "counties_analysed.json", "municipios.json", "br_states.geojson", "pr_counties.geojson")]]:
        assert status(server + ref) == 200, ref
