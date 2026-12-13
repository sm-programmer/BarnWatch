"""The browser importer's network layer (viewer/import-worker.js), run in Node with
fetch recorded: its Earth Engine requests must equal what the Python client sends,
and its service-account sign-in must produce a correctly signed token request."""
import json
import shutil
import subprocess

import pytest

from farmfinder.geometry import ROOT

NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(not NODE, reason="node is not installed")
CHECK = str(ROOT / "tests" / "js" / "worker_check.cjs")


def _run(*args):
    out = subprocess.run([NODE, CHECK, *args], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def _tree(expr):
    """Expand an Earth Engine expression graph into one nested value, so two serializations
    that share sub-values differently compare equal. Arrays of constants become one constant."""
    vals = expr["values"]

    def walk(v):
        if isinstance(v, dict):
            if set(v) == {"valueReference"}:
                return walk(vals[v["valueReference"]])
            if set(v) == {"arrayValue"}:
                items = [walk(x) for x in v["arrayValue"]["values"]]
                if all(isinstance(x, dict) and set(x) == {"constantValue"} for x in items):
                    return {"constantValue": [x["constantValue"] for x in items]}
                return {"arrayValue": items}
            if "functionDefinitionValue" in v:
                d = v["functionDefinitionValue"]
                return {"functionDefinitionValue": {"argumentNames": d["argumentNames"], "body": walk(vals[d["body"]])}}
            return {k: walk(x) for k, x in v.items()}
        if isinstance(v, list):
            return [walk(x) for x in v]
        return v

    return walk(vals[expr["result"]])


def test_earth_engine_requests_match_python_client(tmp_path):
    want = json.loads((ROOT / "tests" / "data" / "ee_expressions.json").read_text(encoding="utf-8"))
    g = tmp_path / "g.json"
    g.write_text(json.dumps({"type": "Polygon", "coordinates": [[[1, 2], [3, 2], [3, 4], [1, 2]]]}), encoding="utf-8")
    got = _run("expr", str(g))
    calls = got["calls"]
    assert [c["url"].rsplit("/", 1)[-1] for c in calls] == ["value:compute", "tables", "tables", "value:compute"]
    assert all(c["auth"] == "Bearer tok" and c["project"] == "proj-1" for c in calls)
    assert _tree(calls[0]["body"]["expression"]) == _tree(want["size"])
    assert _tree(calls[1]["body"]["expression"]) == _tree(want["positions"])
    assert (calls[1]["body"]["fileFormat"], calls[1]["body"]["selectors"]) == ("CSV", ["c"])
    assert _tree(calls[2]["body"]["expression"]) == _tree(want["outlines"])
    assert (calls[2]["body"]["fileFormat"], calls[2]["body"]["selectors"]) == ("GEO_JSON", ["full_plus_code", ".geo"])
    assert _tree(calls[3]["body"]["expression"]) == _tree(want["landcover"])
    # responses are read back correctly: CSV positions, GeoJSON outlines, missing land cover = -1
    assert got["positions"] == [[-55.5, -26.1], [-55.4, -26.2]] and got["outlines"] == 1 and got["wc"] == [40, -1]


def test_service_account_sign_in():
    got = _run("jwt")
    assert got["verified"] and got["token"] == "test-token"
    assert got["url"] == "https://oauth2.googleapis.com/token"
    assert got["grant"] == "urn:ietf:params:oauth:grant-type:jwt-bearer"
    assert got["header"] == {"alg": "RS256", "typ": "JWT"}
    c = got["claims"]
    assert c["aud"] == "https://oauth2.googleapis.com/token" and c["exp"] - c["iat"] == 3600
    assert "https://www.googleapis.com/auth/earthengine" in c["scope"].split()
