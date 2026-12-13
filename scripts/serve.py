"""Serve the explorer and run county imports on this computer.

    .venv/Scripts/python scripts/serve.py [--port 8000]

Serves viewer/ like `python -m http.server`, plus a small import API used by the
"Import data" panel:

    GET  /api/ping              -> {"ok": true}
    POST /api/import            -> {"job": id}   body: county, boundary and key
    GET  /api/import/<id>       -> {"state", "log", "result" | "error"}

Listens on 127.0.0.1 only. Requests must come from this same page (Host and
Origin are checked, JSON body required), so other websites cannot start imports.
The Earth Engine key is held in memory for the length of one job and is never
written to disk or logged.
"""
from __future__ import annotations

import argparse
import io
import json
import sys
import threading
import traceback
import uuid
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
from farmfinder.region_import import ImportStop, run_import  # noqa: E402

VIEWER = ROOT / "viewer"
MAX_BODY = 20 * 1024 * 1024
JOBS: dict[str, dict] = {}
RUN_LOCK = threading.Lock()


class ThreadLog(io.TextIOBase):
    """Routes print() from an import thread into that job's log."""

    def __init__(self, base):
        self.base, self.sinks = base, {}

    def write(self, s):
        sink = self.sinks.get(threading.get_ident())
        if sink is not None:
            for line in s.splitlines():
                if line.strip():
                    sink(line.strip())
            return len(s)
        return self.base.write(s)

    def flush(self):
        self.base.flush()


OUT = ThreadLog(sys.stdout)
sys.stdout = OUT


def worker(job_id: str, req: dict):
    job = JOBS[job_id]
    log = lambda m: job["log"].append(str(m))
    OUT.sinks[threading.get_ident()] = log
    try:
        with RUN_LOCK:  # Earth Engine initialisation is process-wide: one import at a time
            job["state"] = "running"
            job["result"] = run_import(req, log=log)
            job["state"] = "done"
    except ImportStop as e:
        job["state"], job["error"] = "error", str(e)
    except Exception as e:  # unexpected: report the type and message, keep the trace on the console
        job["state"], job["error"] = "error", f"{type(e).__name__}: {str(e)[:400]}"
        sys.__stderr__.write(traceback.format_exc())
    finally:
        req.pop("key", None)
        OUT.sinks.pop(threading.get_ident(), None)


class Handler(SimpleHTTPRequestHandler):
    def _local(self) -> bool:
        host = (self.headers.get("Host") or "").split(":")[0]
        origin = self.headers.get("Origin")
        okhost = host in ("localhost", "127.0.0.1")
        okorigin = origin is None or origin.split("://")[-1].split(":")[0] in ("localhost", "127.0.0.1")
        return okhost and okorigin

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        if self.path.startswith("/data/regions/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        if self.path.startswith("/api/"):
            if not self._local():
                return self._json(403, {"error": "forbidden"})
            if self.path == "/api/ping":
                return self._json(200, {"ok": True})
            if self.path.startswith("/api/import/"):
                job = JOBS.get(self.path.rsplit("/", 1)[-1])
                if not job:
                    return self._json(404, {"error": "no such job"})
                return self._json(200, {k: job.get(k) for k in ("state", "log", "result", "error")})
            return self._json(404, {"error": "not found"})
        return super().do_GET()

    def do_POST(self):
        if self.path != "/api/import":
            return self._json(404, {"error": "not found"})
        if not self._local() or "application/json" not in (self.headers.get("Content-Type") or ""):
            return self._json(403, {"error": "forbidden"})
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0 or n > MAX_BODY:
            return self._json(413, {"error": "body too large or empty"})
        try:
            req = json.loads(self.rfile.read(n))
            for f in ("iso3", "country", "region_id", "name", "geometry", "key"):
                if f not in req:
                    raise ValueError(f"missing {f}")
        except Exception as e:
            return self._json(400, {"error": f"bad request: {e}"})
        if any(j["state"] in ("queued", "running") for j in JOBS.values()):
            return self._json(409, {"error": "An import is already running. Wait for it to finish."})
        job_id = uuid.uuid4().hex[:12]
        JOBS[job_id] = {"state": "queued", "log": [], "result": None, "error": None}
        threading.Thread(target=worker, args=(job_id, req), daemon=True).start()
        return self._json(202, {"job": job_id})

    def log_message(self, fmt, *args):
        if self.path.startswith("/api/import") and self.command == "POST":
            sys.__stderr__.write(f"import requested: {args[1] if len(args) > 1 else ''}\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    a = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), partial(Handler, directory=str(VIEWER)))
    sys.__stdout__.write(f"Farm Finder: http://localhost:{a.port}/  (Ctrl+C to stop)\n")
    sys.__stdout__.flush()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
