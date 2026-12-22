#!/usr/bin/env python3
"""A stand-in lrclib for tests. fake_lrclib.py DIR: reads DIR/records.json, answers 503 while DIR/down exists, logs each request to
DIR/log, 503 too once DIR/down_after holds a request count it has passed, and writes its port to DIR/port. /get and /search behave like lrclib's: TrackNotFound is a real 404 body, and q is a word match."""
import http.server, json, os, sys, urllib.parse

d = sys.argv[1]


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body):
        self.send_response(code)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        with open(os.path.join(d, "log"), "a") as f:
            f.write(self.path + "\n")
        limit = os.path.join(d, "down_after")
        if os.path.exists(limit) and sum(1 for _ in open(os.path.join(d, "log"))) > int(open(limit).read()):
            return self.send(503, {"name": "ServerOverloaded"})
        if os.path.exists(os.path.join(d, "down")):
            return self.send(503, {"name": "ServerOverloaded"})
        u = urllib.parse.urlparse(self.path)
        p = {k: v[0].lower() for k, v in urllib.parse.parse_qs(u.query).items()}
        recs = json.load(open(os.path.join(d, "records.json")))
        hit = lambda r: (not p.get("artist_name") or p["artist_name"] == r["artistName"].lower()) \
            and (not p.get("track_name") or p["track_name"] == r["trackName"].lower()) \
            and (not p.get("q") or all(w in f"{r['artistName']} {r['trackName']} {r['albumName']}".lower() for w in p["q"].split()))
        found = [r for r in recs if hit(r)]
        if u.path.endswith("/get"):
            return self.send(200, found[0]) if found else self.send(404, {"name": "TrackNotFound", "code": 404})
        self.send(200, found[:20])


s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
with open(os.path.join(d, "port.part"), "w") as f:
    f.write(str(s.server_address[1]))
os.replace(os.path.join(d, "port.part"), os.path.join(d, "port"))
s.serve_forever()
