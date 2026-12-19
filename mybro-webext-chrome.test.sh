#!/bin/sh
# Round-2 chrome-route evidence harness: packs the shim probe fixture into a
# real signed CRX3, installs it through the production chrome route on real
# macOS WebKit, and harvests the magic-channel log plus the loopback beacons.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$ROOT/scripts/real-harness-lock.sh"
mybro_real_harness_lock_acquire

PORT=18082
TMPDIR_CHROME=$(mktemp -d /tmp/mybro-webext-chrome.XXXXXX)
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  chmod -R u+w "$TMPDIR_CHROME" 2>/dev/null || true
  rm -rf "$TMPDIR_CHROME"
  mybro_real_harness_lock_release
}
trap cleanup EXIT INT TERM

# Pack the probe fixture through the same wire format the verifier parses.
(cd "$ROOT/ext/mybro-native" && cargo run --quiet --example crx-pack -- \
  "$ROOT/ext/mybro-native/test-fixtures/webextension-chrome-probe" \
  "$TMPDIR_CHROME/probe.crx") || {
  echo "crx-pack failed" >&2
  exit 1
}

cat >"$TMPDIR_CHROME/server.py" <<'PYSERVER'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.parse
import os

PORT = 18082
LOG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "beacon.log")

import threading
BEACONS = []
BEACON_LOCK = threading.Lock()

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        pass

    def _send(self, code, body, content_type="text/plain"):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/probe-target":
            self._send(200, "<!doctype html><html><head><meta charset=\"utf-8\"><title>PROBE-TARGET</title></head><body>probe target</body></html>", "text/html; charset=utf-8")
        elif path == "/probe-beacons":
            with BEACON_LOCK:
                import json
                self._send(200, json.dumps(BEACONS), "application/json")
        else:
            self._send(404, "not found")

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/probe-beacon":
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode("utf-8", "replace") if length else ""
            import time
            with BEACON_LOCK:
                BEACONS.append(body)
            with open(LOG, "a", encoding="utf-8") as handle:
                handle.write(f"{time.time():.2f} " + body + "\n")
            self._send(200, "ok")
        else:
            self._send(404, "not found")

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
PYSERVER

python3 "$TMPDIR_CHROME/server.py" >"$TMPDIR_CHROME/server.log" 2>&1 &
SERVER_PID=$!

ready=0
i=0
while [ "$i" -lt 50 ]; do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "chrome-probe fixture server exited during startup:" >&2
    cat "$TMPDIR_CHROME/server.log" >&2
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
  echo "chrome-probe fixture server did not listen on 127.0.0.1:$PORT" >&2
  exit 1
fi

export MYBRO_WEBEXTENSION_TEST_FIXTURE="$ROOT/ext/mybro-native/test-fixtures/webextension-mv3"
export MYBRO_WEBEXTENSION_TEST_STATE_DIR="$TMPDIR_CHROME/extension-state"
export MYBRO_CHROME_PROBE_CRX="$TMPDIR_CHROME/probe.crx"
export MYBRO_CHROME_PROBE_BEACON_LOG="$TMPDIR_CHROME/beacon.log"
mkdir -p "$MYBRO_WEBEXTENSION_TEST_STATE_DIR"
cd "$ROOT"

set +e
nsh test --target macos mybro-webext-chrome.test.tsx 2>&1
result=$?
set -e

if [ -f "$TMPDIR_CHROME/beacon.log" ]; then
  echo "CHROMEWEBEXT BEACONS: $(wc -l < "$TMPDIR_CHROME/beacon.log" | tr -d ' ') received"
  while IFS= read -r line; do
    echo "CHROMEWEBEXT BEACON ${line}" | cut -c1-1200
  done < "$TMPDIR_CHROME/beacon.log"
else
  echo "CHROMEWEBEXT BEACONS: none"
fi

if [ "$result" -ne 0 ]; then
  echo "CHROMEWEBEXT FAIL" >&2
  exit 1
fi
echo "CHROMEWEBEXT PASS"

echo "CHROMEWEBEXT TRACE: $(cat /tmp/mybro-channel-trace.log 2>/dev/null | wc -l | tr -d ' ') lines"
sed -e 's/^/CHROMEWEBEXT TRACELINE /' /tmp/mybro-channel-trace.log 2>/dev/null || true

