#!/usr/bin/env python3
"""Local dev server for media-tracking/site with Cache-Control: no-store and POST /__telemetry logging."""
import json, os, sys
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
SITE_DIR = os.path.join(ROOT, "site")
LOG_PATH = os.path.join(ROOT, ".dev-telemetry.jsonl")


class DevHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=SITE_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def do_POST(self):
        if self.path.split("?")[0] == "/__telemetry":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8", errors="replace") if length else "{}"
            try:
                evt = json.loads(raw)
            except Exception:
                evt = {"raw": raw}
            evt.setdefault("serverAt", datetime.now().isoformat(timespec="seconds"))
            with open(LOG_PATH, "a", encoding="utf-8") as f:
                f.write(json.dumps(evt) + "\n")
            summary = f"[TELEMETRY {evt.get('serverAt')}] {evt.get('type','evt')} {evt.get('name','')} {evt.get('status','')} {evt.get('durationMs','')}ms {evt.get('endpoint') or evt.get('detail') or evt.get('error') or ''}"
            print(summary.strip(), flush=True)
            self.send_response(204)
            self.end_headers()
            return
        self.send_response(404)
        self.end_headers()

    def log_message(self, fmt, *args):
        # Keep access logs concise; suppress noisy 204 telemetry access lines
        if "/__telemetry" in (args[0] if args else ""):
            return
        super().log_message(fmt, *args)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    server = ThreadingHTTPServer(("127.0.0.1", port), DevHandler)
    print(f"Serving {SITE_DIR} on http://127.0.0.1:{port}/ (no-store + /__telemetry -> {LOG_PATH})", flush=True)
    server.serve_forever()
