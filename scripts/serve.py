"""Serve the explorer locally, the same way Netlify serves it.

    .venv/Scripts/python scripts/serve.py [--port 8000]

Serves viewer/ as static files, plus the one route netlify.toml adds:

    GET /ms/global-buildings/...  ->  https://minedbuildings.z5.web.core.windows.net/global-buildings/...

Microsoft's footprint server does not allow cross-site reads, so the browser
importer reads it through this same-origin path. Only GET under
/ms/global-buildings/ is forwarded; nothing else leaves this computer.
Imports themselves run in the browser (viewer/import-worker.js).
Listens on 127.0.0.1 only.
"""
from __future__ import annotations

import argparse
import shutil
import sys
import urllib.error
import urllib.request
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VIEWER = ROOT / "viewer"
MS_PREFIX = "/ms/global-buildings/"
MS_HOST = "https://minedbuildings.z5.web.core.windows.net/"


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/ms/"):
            return self._proxy()
        return super().do_GET()

    def _proxy(self):
        path = self.path.split("?", 1)[0]
        if not path.startswith(MS_PREFIX) or ".." in path:
            return self.send_error(404)
        try:
            up = urllib.request.urlopen(MS_HOST + path[len("/ms/"):], timeout=60)
        except urllib.error.HTTPError as e:
            return self.send_error(e.code)
        except OSError as e:
            return self.send_error(502, str(e)[:200])
        with up:
            self.send_response(200)
            for h in ("Content-Type", "Content-Length", "Last-Modified", "ETag"):
                if up.headers.get(h):
                    self.send_header(h, up.headers[h])
            self.end_headers()
            try:
                shutil.copyfileobj(up, self.wfile, 1 << 20)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def log_message(self, fmt, *args):
        if self.path.startswith("/ms/"):
            sys.stderr.write(f"proxy {self.path[:120]} {args[1] if len(args) > 1 else ''}\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    a = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), partial(Handler, directory=str(VIEWER)))
    print(f"BarnWatch: http://localhost:{a.port}/  (Ctrl+C to stop)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
