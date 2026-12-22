#!/bin/sh
# Run a command with a throwaway self-signed TLS server on 127.0.0.1:18443.
# The server and certificate are always removed when the command exits.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$ROOT/scripts/real-harness-lock.sh"
mybro_real_harness_lock_acquire

# Harness-only owner-auth seam: native debug builds still run the real public
# LAContext.canEvaluatePolicy(deviceOwnerAuthentication) preflight, then skip
# only the interactive evaluatePolicy prompt and continue on its success path.
# Release builds ignore this variable. This is evidence of the post-policy
# fill pipeline, not evidence that a user completed Touch ID.
export MYBRO_VAULT_TEST_OWNER_AUTH_ACCEPT=1
# Harness-only corrupt-state seed: the native module still inserts fixed
# invalid bytes itself; no session-state bytes ever cross the JS boundary.
export MYBRO_WEBVIEW_TEST_INTERACTION_STATE=1

PORT=18443
TMPDIR_TLS=$(mktemp -d /tmp/mybro-webview-tls.XXXXXX)
FILE_FIXTURE=/tmp/mybro-webview-file-test.html
FILE_FIXTURE_CREATED=0
SERVER_PID=""
PROBE_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  if [ -n "$PROBE_PID" ] && kill -0 "$PROBE_PID" 2>/dev/null; then
    kill "$PROBE_PID" 2>/dev/null || true
    wait "$PROBE_PID" 2>/dev/null || true
  fi
  rm -rf "$TMPDIR_TLS"
  if [ "$FILE_FIXTURE_CREATED" = 1 ]; then
    rm -f "$FILE_FIXTURE"
  fi
  mybro_real_harness_lock_release
}
trap cleanup EXIT INT TERM


if [ -e "$FILE_FIXTURE" ]; then
  echo "refusing to replace existing $FILE_FIXTURE" >&2
  exit 1
fi
FILE_FIXTURE_CREATED=1
cat >"$FILE_FIXTURE" <<'EOF'
<!doctype html><html><head><meta charset="utf-8"><title>mybro file fixture</title></head><body>mybro local file fixture</body></html>
EOF

cat >"$TMPDIR_TLS/probe_server.py" <<'PYPROBE'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import base64
import html
import json
import threading
import time
import urllib.parse

PORT = 18080
requests = []
lock = threading.Lock()
png = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

probe_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro content blocking probe</title></head><body><script>
(function () {
  const mode = new URLSearchParams(location.search).get('mode') || 'first';
  const encodedMode = encodeURIComponent(mode);
  const tracker = 'http://localhost:18080';
  const state = { mode, done: false, controlEvent: 'pending', blockedEvent: 'pending', downloadedEvent: 'pending' };
  window.blockingProbe = state;
  function loadImage(url, key) {
    return new Promise((resolve) => {
      const image = new Image();
      image.onload = () => { state[key] = 'load'; resolve(); };
      image.onerror = () => { state[key] = 'error'; resolve(); };
      image.src = url;
    });
  }
  Promise.all([
    loadImage(tracker + '/control.png?mode=' + encodedMode, 'controlEvent'),
    loadImage(tracker + '/mybro-content-blocking-selftest/v1/pixel.png?mode=' + encodedMode, 'blockedEvent'),
    loadImage(tracker + '/mybro-downloaded-rules-selftest/v1/pixel.png?mode=' + encodedMode, 'downloadedEvent')
  ]).then(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const entries = await (await fetch('/log?mode=' + encodedMode, { cache: 'no-store' })).json();
    const forMode = entries.filter((entry) => entry.includes('mode=' + mode));
    window.blockingProbe = Object.assign({}, state, {
      done: true,
      entries: forMode,
      controlSeen: forMode.some((entry) => entry.includes('/control.png')),
      blockedSeen: forMode.some((entry) => entry.includes('/mybro-content-blocking-selftest/v1/pixel.png')),
      downloadedSeen: forMode.some((entry) => entry.includes('/mybro-downloaded-rules-selftest/v1/pixel.png'))
    });
  }).catch((error) => {
    window.blockingProbe = Object.assign({}, state, { done: true, probeError: String(error), entries: [], controlSeen: false, blockedSeen: false });
  });
}());
</script></body></html>"""

notification_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro notification probe</title></head><body>notification probe</body></html>"""

# The thumbnail probe fixture: a solid warm top half over a solid cool bottom
# half. Flat color compresses to a few kilobytes of JPEG, so the captured
# data URL is small enough to hand back into the page for a canvas pixel
# decode, and the two distant hues give dominant-channel assertions that
# compression artifacts cannot flip.
thumb_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro thumbnail probe fixture</title><style>
html,body{margin:0;padding:0;width:100%;height:100%}
#thumb-top{height:50%;background:#e03030}
#thumb-bottom{height:50%;background:#2040d8}
</style></head><body><div id="thumb-top"></div><div id="thumb-bottom"></div></body></html>"""

# The blank-after-background-load probe fixture (A2 measurement): a full-bleed
# green page whose bytes are dribbled so a navigation can still be in flight
# when the harness hides the webview mid-load. The first chunk commits the
# document (paint instrumentation starts at once); the tail completes it after
# the delay, so load completion can happen entirely while hidden. The flat
# green is the compositor-truth signal the screenshot analysis samples; the
# script only records evidence (rAF ticks, visibility events, timing), never
# assertions.
blankprobe_head = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro blank probe fixture</title><style>
html,body{margin:0;padding:0;width:100%;height:100%;background:#10c858}
#bpfill{position:fixed;left:0;top:0;width:100%;height:100%;background:#10c858}
</style><script>
window.__bp = { raf: 0, visEvents: [], headAt: Math.round(performance.now()) };
(function bpLoop(){ window.__bp.raf += 1; requestAnimationFrame(bpLoop); }());
document.addEventListener('visibilitychange', function () {
  window.__bp.visEvents.push(document.visibilityState + '@' + Math.round(performance.now()));
});
</script></head><body><div id="bpfill"></div>"""

blankprobe_tail = b"""<script>window.__bp.tailAt = Math.round(performance.now());</script></body></html>"""

# The downloadable-rules fixture. The canary rule exercises the converter's
# domain-anchor, port, path, separator, image-type and third-party handling
# end to end; the cosmetic and important lines exist so the conversion has a
# non-empty skipped taxonomy. The third-party option mirrors the production
# false-positive posture: first-party loads of the same URL must survive.
filter_list = b"""[Adblock Plus 1.1]
! mybro harness fixture
||localhost:18080/mybro-downloaded-rules-selftest/v1/pixel.png^$image,third-party
##.ad-banner
||example.invalid^$important
"""
vault_login_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro vault login fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input id="username" name="username" autocomplete="username">
  <input id="password" name="password" type="password" autocomplete="current-password">
  <button id="submit" type="submit">Sign in</button>
</form>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""

vault_heuristic_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro vault heuristic fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input id="identity" name="email" type="email" placeholder="Email">
  <input id="password" name="password" type="password">
  <input id="submit" type="submit" value="Sign in">
</form>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""

vault_iframe_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro vault iframe host fixture</title></head><body>
<iframe id="login-frame" src="http://iframe.localhost:18080/vault-frame" style="width:300px;height:100px"></iframe>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""

# The frame both has a prefilled login form (a capture vector if the shim ever
# enters frames) and deliberately posts a vault-shaped forgery. Native must use
# frameInfo.isMainFrame, so neither vector can produce a prompt or a write.
vault_frame_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro vault iframe fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input name="username" autocomplete="username" value="mybro-fixture-iframe-user-do-not-use">
  <input name="password" type="password" autocomplete="current-password" value="MYBRO-FIXTURE-IFRAME-NOT-A-REAL-PASSWORD">
  <button type="submit">Sign in</button>
</form>
<script>
(function () {
  try { document.getElementById('login').requestSubmit(); } catch (error) {}
  var tries = 0;
  function post() {
    var direct = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nsh;
    var payload = JSON.stringify({
      type: 'mybro:vaultSubmit',
      username: 'mybro-fixture-iframe-user-do-not-use',
      password: 'MYBRO-FIXTURE-IFRAME-NOT-A-REAL-PASSWORD',
      origin: 'https://mybro-forged-fixture.invalid'
    });
    if (direct) {
      direct.postMessage(payload);
      window.vaultFramePosted = true;
    } else if (window.nsh && window.nsh.postMessage) {
      window.nsh.postMessage(payload);
      window.vaultFramePosted = true;
    } else if (++tries < 100) {
      setTimeout(post, 50);
    }
  }
  post();
}());
</script>
</body></html>"""

vault_submit_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro vault submit target</title></head><body>vault submit complete</body></html>"""

def interaction_html(page, token):
    safe_page = html.escape(page, quote=True)
    safe_token = html.escape(token, quote=True)
    blocked_image = ""
    if token:
        blocked_image = f'<img src="http://localhost:18080/mybro-content-blocking-selftest/v1/pixel.png?itoken={safe_token}" alt="" style="width:1px;height:1px">'
    return f"""<!doctype html><html><head><meta charset="utf-8"><title>mybro interaction {safe_page}</title></head><body>
{blocked_image}
<div style="height:2200px">interaction fixture page {safe_page}</div>
<input id="interaction-input" autocomplete="off">
<script>window.interactionFixturePage = {json.dumps(page)};</script>
</body></html>""".encode()

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def send_bytes(self, status, body, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        with lock:
            requests.append(self.path)
            snapshot = list(requests)
        path = urllib.parse.urlsplit(self.path).path
        if path == "/probe":
            self.send_bytes(200, probe_html, "text/html; charset=utf-8")
        elif path == "/notification":
            self.send_bytes(200, notification_html, "text/html; charset=utf-8")
        elif path == "/thumb":
            self.send_bytes(200, thumb_html, "text/html; charset=utf-8")
        elif path == "/interaction":
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            page = query.get("page", ["1"])[0]
            token = query.get("itoken", [""])[0]
            self.send_bytes(200, interaction_html(page, token), "text/html; charset=utf-8")
        elif path == "/vault-login":
            self.send_bytes(200, vault_login_html, "text/html; charset=utf-8")
        elif path == "/vault-heuristic":
            self.send_bytes(200, vault_heuristic_html, "text/html; charset=utf-8")
        elif path == "/vault-iframe":
            self.send_bytes(200, vault_iframe_html, "text/html; charset=utf-8")
        elif path == "/vault-frame":
            self.send_bytes(200, vault_frame_html, "text/html; charset=utf-8")
        elif path == "/log":
            self.send_bytes(200, json.dumps(snapshot).encode(), "application/json")
        elif path == "/blankprobe":
            # Dribbled response: commit the document at once, complete it
            # after the delay (default 1600ms, ?ms= overrides) so the harness
            # can hide the webview mid-load and let completion happen hidden.
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try:
                delay_ms = int(query.get("ms", ["1600"])[0])
            except ValueError:
                delay_ms = 1600
            delay_ms = max(0, min(delay_ms, 8000))
            body = blankprobe_head + blankprobe_tail
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(blankprobe_head)
                self.wfile.flush()
                time.sleep(delay_ms / 1000.0)
                self.wfile.write(blankprobe_tail)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
        elif path == "/easyprivacy-test.txt":
            self.send_bytes(200, filter_list, "text/plain; charset=utf-8")
        elif path in ("/control.png", "/mybro-content-blocking-selftest/v1/pixel.png", "/mybro-downloaded-rules-selftest/v1/pixel.png"):
            self.send_bytes(200, png, "image/png")
        elif path == "/slow-download":
            chunk = b"x" * 65536
            chunks = 200
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", "attachment; filename=slow-download.bin")
            self.send_header("Content-Length", str(len(chunk) * chunks))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                for _ in range(chunks):
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    time.sleep(0.1)
            except (BrokenPipeError, ConnectionResetError):
                pass
        else:
            self.send_bytes(404, b"not found", "text/plain")

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            # The body is discarded immediately by design: fixture passwords
            # must not enter server logs, request snapshots, or test output.
            self.rfile.read(length)
        path = urllib.parse.urlsplit(self.path).path
        if path == "/vault-submit":
            self.send_bytes(200, vault_submit_html, "text/html; charset=utf-8")
        else:
            self.send_bytes(404, b"not found", "text/plain")

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
PYPROBE

openssl req -x509 -newkey rsa:2048 \
  -keyout "$TMPDIR_TLS/key.pem" \
  -out "$TMPDIR_TLS/cert.pem" \
  -days 1 -nodes \
  -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  >/dev/null 2>&1

python3 "$TMPDIR_TLS/probe_server.py" >"$TMPDIR_TLS/probe-server.log" 2>&1 &
PROBE_PID=$!

probe_ready=0
i=0
while [ "$i" -lt 50 ]; do
  if ! kill -0 "$PROBE_PID" 2>/dev/null; then
    echo "content-blocking probe server exited during startup:" >&2
    cat "$TMPDIR_TLS/probe-server.log" >&2
    exit 1
  fi
  if nc -z 127.0.0.1 18080 >/dev/null 2>&1; then
    probe_ready=1
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

if [ "$probe_ready" -ne 1 ]; then
  echo "content-blocking probe server did not listen on 127.0.0.1:18080" >&2
  cat "$TMPDIR_TLS/probe-server.log" >&2
  exit 1
fi

cat >"$TMPDIR_TLS/tls_server.py" <<'PYTLS'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ssl
import sys
import time
import urllib.parse

vault_login_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro vault TLS login fixture</title></head><body>
<form id="login" method="post" action="/vault-submit">
  <input id="username" name="username" autocomplete="username">
  <input id="password" name="password" type="password" autocomplete="current-password">
  <button id="submit" type="submit">Sign in</button>
</form>
<script>window.vaultFixtureReady = true;</script>
</body></html>"""
ordinary_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro TLS fixture</title></head><body>mybro TLS fixture</body></html>"""
submit_html = b"""<!doctype html><html><head><meta charset="utf-8"><title>mybro TLS vault submit target</title></head><body>vault submit complete</body></html>"""

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def send_bytes(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/vault-hanging":
            time.sleep(8)
            self.send_bytes(200, ordinary_html)
        elif path == "/vault-login":
            self.send_bytes(200, vault_login_html)
        else:
            self.send_bytes(200, ordinary_html)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        if urllib.parse.urlsplit(self.path).path == "/vault-submit":
            self.send_bytes(200, submit_html)
        else:
            self.send_bytes(404, b"not found")

context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(sys.argv[1], sys.argv[2])
server = ThreadingHTTPServer(("127.0.0.1", 18443), Handler)
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
PYTLS

cat >"$TMPDIR_TLS/blankprobe_analyze.py" <<'PYANALYSIS'
# Blank-after-background-load probe analysis (A2 measurement batch). Decodes
# the harness screenshots the test driver saved, locates the magenta/cyan
# marker swatches flanking the probe strip, samples the region between them
# and classifies each screenshot. This is compositor-truth evidence (the
# window server composite), never a takeSnapshot proxy.
#
# Truthfulness contract:
#   - INFRA problems (missing files, undecodable PNGs, missing markers, the
#     visible control cycle not green, a hidden stage not showing the orange
#     container) mean the probe itself is broken: exit nonzero.
#   - The measurement outcome per hidden-load cycle (rendered vs blank) is
#     evidence, never a failure: both outcomes print and exit status stays
#     clean, because a reproduction is a product finding for the parent to
#     triage, not a verification regression.
import glob
import os
import shutil
import struct
import sys
import zlib

# Reference sRGB values, kept for the audit trail in the comment below; the
# classifier deliberately does not match against them (see the color-management
# note at the classifier).
#   fixture green #10c858, container orange #ff8000, markers #ff00ff/#00ffff

def decode_png(path):
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    pos = 8
    width = height = bitdepth = colortype = interlace = None
    idat = b""
    while pos + 8 <= len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        ctype = data[pos + 4:pos + 8]
        chunk = data[pos + 8:pos + 8 + length]
        if ctype == b"IHDR":
            width, height, bitdepth, colortype, _comp, _filt, interlace = struct.unpack(">IIBBBBB", chunk)
        elif ctype == b"IDAT":
            idat += chunk
        elif ctype == b"IEND":
            break
        pos += 12 + length
    if width is None:
        raise ValueError("no IHDR")
    if bitdepth != 8:
        raise ValueError(f"bit depth {bitdepth} unsupported")
    if colortype == 6:
        bpp = 4
    elif colortype == 2:
        bpp = 3
    else:
        raise ValueError(f"color type {colortype} unsupported")
    if interlace != 0:
        raise ValueError("interlaced PNG unsupported")
    raw = zlib.decompress(idat)
    stride = width * bpp
    rows = []
    prev = bytearray(stride)
    off = 0
    for _y in range(height):
        f = raw[off]
        line = bytearray(raw[off + 1:off + 1 + stride])
        off += 1 + stride
        if f == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xff
        elif f == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xff
        elif f == 3:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xff
        elif f == 4:
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pred) & 0xff
        elif f != 0:
            raise ValueError(f"unknown filter {f}")
        rows.append(line)
        prev = line
    return width, height, bpp, rows

# Color management measured fact behind this classifier (macOS 27.2.1, Liquid
# Retina wide-gamut display): the window-server composite is in DEVICE color
# space, so flat sRGB colors arrive shifted — measured on the first run,
# fixture magenta #ff00ff composited back as rgb(234,51,247), cyan #00ffff as
# rgb(117,251,253), fixture green #10c858 as rgb(92,197,101), container orange
# #ff8000 as rgb(239,135,51), while white stayed exact. Absolute-tolerance
# matching against sRGB expectations therefore misfires; the classifier uses
# hue signatures (channel dominance relationships), which gamut mapping
# preserves, and every verdict line reports the raw sampled RGB so a future
# shift is auditable instead of silent.
def pixel(rows, bpp, x, y):
    i = x * bpp
    row = rows[y]
    return (row[i], row[i + 1], row[i + 2])

def is_magenta(px):
    r, g, b = px
    return r > 170 and b > 170 and g < 130 and (r - g) > 60 and (b - g) > 60

def is_cyan(px):
    r, g, b = px
    return g > 200 and b > 200 and r < 170 and (g - r) > 60 and (b - r) > 60

def find_marker(rows, width, height, bpp, pred):
    # downsampled scan; the bbox of hits bounds the solid marker rectangle
    xs = []
    ys = []
    step = 4
    for y in range(0, height, step):
        for x in range(0, width, step):
            if pred(pixel(rows, bpp, x, y)):
                xs.append(x)
                ys.append(y)
    if not xs:
        return None
    return min(xs), max(xs), min(ys), max(ys), len(xs)

def classify(px):
    r, g, b = px
    if r > 220 and g > 220 and b > 220:
        return "white"
    if g > 120 and g > r + 25 and g > b + 40:
        return "green"
    if r > 180 and r > g + 40 and 60 < g and b < 120:
        return "orange"
    return f"other{px}"

def analyze(path):
    width, height, bpp, rows = decode_png(path)
    mag = find_marker(rows, width, height, bpp, is_magenta)
    cyan = find_marker(rows, width, height, bpp, is_cyan)
    if not mag or not cyan:
        return {"error": f"markers missing (magenta {bool(mag)} cyan {bool(cyan)})", "width": width, "height": height}
    x0 = mag[1] + 4
    x1 = cyan[0] - 4
    y0 = max(mag[2], cyan[2]) + 2
    y1 = min(mag[3], cyan[3]) - 2
    if x1 <= x0 or y1 <= y0:
        return {"error": f"degenerate region x{x0}-{x1} y{y0}-{y1}", "width": width, "height": height}
    counts = {}
    samples = []
    for gy in range(3):
        for gx in range(3):
            x = x0 + (x1 - x0) * (2 * gx + 1) // 6
            y = y0 + (y1 - y0) * (2 * gy + 1) // 6
            px = pixel(rows, bpp, x, y)
            c = classify(px)
            counts[c.split("other")[0] if c.startswith("other") else c] = counts.get(c.split("other")[0] if c.startswith("other") else c, 0) + 1
            samples.append(f"{c}@({x},{y}){px}")
    return {"counts": counts, "samples": samples, "region": [x0, x1, y0, y1], "width": width, "height": height}

def dominant(result):
    counts = result.get("counts") or {}
    if not counts:
        return "none"
    return max(counts.items(), key=lambda kv: kv[1])[0]

def main():
    files = sorted(glob.glob("/tmp/mybro-blankprobe-*.png"))
    if not files:
        print("BLANKPROBE INFRA: no screenshots found")
        return 1
    evidence_dir = "/tmp/mybro-blankprobe-last"
    shutil.rmtree(evidence_dir, ignore_errors=True)
    os.makedirs(evidence_dir, exist_ok=True)
    infra = []
    verdicts = {}
    for path in files:
        name = os.path.basename(path)[len("mybro-blankprobe-"):-len(".png")]
        shutil.copy2(path, os.path.join(evidence_dir, os.path.basename(path)))
        try:
            result = analyze(path)
        except Exception as error:
            infra.append(f"{name}: undecodable screenshot: {error}")
            continue
        if "error" in result:
            infra.append(f"{name}: {result['error']}")
            continue
        dom = dominant(result)
        counts = result["counts"]
        verdicts[name] = dom
        print(f"BLANKPROBE-ANALYSIS {name} dominant={dom} counts={counts} region={result['region']} image={result['width']}x{result['height']}")
        for sample in result["samples"][:3]:
            print(f"BLANKPROBE-SAMPLE {name} {sample}")
    # Infrastructure validation. c0 is the visible positive control: the
    # measurement pipeline must see the green fixture there. Hidden stages
    # must show the orange container: anything else means the webview was
    # not compositor-invisible during the load, so the cycle tested nothing.
    if verdicts.get("c0-shown") != "green":
        infra.append(f"c0-shown positive control not green (dominant={verdicts.get('c0-shown', 'missing')})")
    for name, dom in sorted(verdicts.items()):
        if name.endswith("-hidden") and dom != "orange":
            infra.append(f"{name} hidden stage not orange (dominant={dom}): the webview was not proven invisible while loading")
    for name, dom in sorted(verdicts.items()):
        if name.endswith("-shown") and name != "c0-shown":
            cycle = name.split("-")[0]
            hidden = f"{cycle}-hidden"
            if hidden not in verdicts:
                infra.append(f"{name} has no matching hidden screenshot")
    rendered = sorted(n.split("-")[0] for n, d in verdicts.items() if n.endswith("-shown") and n != "c0-shown" and d == "green")
    blank_detail = {n.split("-")[0]: d for n, d in verdicts.items() if n.endswith("-shown") and n != "c0-shown" and d != "green"}
    # A shown stage that is not the fixture's green is a load whose rendering
    # did not reach the screen — the blanking measurement. Orange means the
    # transparent-blanked webview let the container show through (mybro runs
    # webviews with drawsBackground off); white means an opaque blank layer.
    print(f"BLANKPROBE RESULT rendered-hidden-loads={rendered} blank-hidden-loads={sorted(blank_detail)} blank-detail={blank_detail} evidence={evidence_dir}")
    if infra:
        for item in infra:
            print(f"BLANKPROBE INFRA: {item}")
        return 1
    print("BLANKPROBE PIPELINE: validated (positive control green, hidden stages orange)")
    return 0

sys.exit(main())
PYANALYSIS

python3 "$TMPDIR_TLS/tls_server.py" "$TMPDIR_TLS/cert.pem" "$TMPDIR_TLS/key.pem" >"$TMPDIR_TLS/server.log" 2>&1 &
SERVER_PID=$!

ready=0
i=0
while [ "$i" -lt 50 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "TLS test server exited during startup:" >&2
    cat "$TMPDIR_TLS/server.log" >&2
    exit 1
  fi
  if nc -z 127.0.0.1 "$PORT" >/dev/null 2>&1; then
    ready=1
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

if [ "$ready" -ne 1 ]; then
  echo "TLS test server did not listen on 127.0.0.1:$PORT" >&2
  cat "$TMPDIR_TLS/server.log" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- env MYBRO_WEBVIEW_TEST_DIALOGS=1 MYBRO_WEBVIEW_TEST_NOTIFICATION_DENY_ORIGINS=http://deny.localhost:18080,http://private.localhost:18080 nsh test --target macos mybro-webview.test.tsx
fi

# Stale probe screenshots from a previous run must never masquerade as this
# run's evidence (the harness lock serializes real harnesses, but a crashed
# run can leave files behind).
rm -f /tmp/mybro-blankprobe-c0-shown.png /tmp/mybro-blankprobe-c1-hidden.png /tmp/mybro-blankprobe-c1-shown.png /tmp/mybro-blankprobe-c2-hidden.png /tmp/mybro-blankprobe-c2-shown.png /tmp/mybro-blankprobe-c3-hidden.png /tmp/mybro-blankprobe-c3-shown.png

set +e
"$@"
command_status=$?
set -e

# Compositor-truth analysis of the blank-after-background-load probe. Runs
# even when the harness command failed (its screenshots still diagnose how
# far the run got), but only its own infrastructure problems affect the exit
# status: a reproduced blanking bug is measurement evidence, printed, never
# a verification failure.
analysis_status=0
if ls /tmp/mybro-blankprobe-c*.png >/dev/null 2>&1; then
  set +e
  python3 "$TMPDIR_TLS/blankprobe_analyze.py"
  analysis_status=$?
  set -e
  # The PNGs are the primary compositor-truth artifacts and small (~75KB
  # each): archive them beside the lane's other verification artifacts so a
  # reproduction — or a pipeline regression — is inspectable after /tmp ages
  # out. MYBRO_VERIFY_ARTIFACTS is honored exactly as verify.sh reads it.
  blankprobe_archive="${MYBRO_VERIFY_ARTIFACTS:-$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd)/.nsh/verification}/blankprobe"
  mkdir -p "$blankprobe_archive" 2>/dev/null && cp /tmp/mybro-blankprobe-c*.png "$blankprobe_archive/" 2>/dev/null && echo "BLANKPROBE evidence archived to $blankprobe_archive"
else
  echo "BLANKPROBE INFRA: no probe screenshots were produced (the probe runs near the end of the harness; an earlier failure skips it)"
  if [ "$command_status" -eq 0 ]; then
    analysis_status=1
  fi
fi

if [ "$command_status" -ne 0 ]; then
  exit "$command_status"
fi
if [ "$analysis_status" -ne 0 ]; then
  exit "$analysis_status"
fi
