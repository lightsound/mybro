#!/bin/sh
# M9 evidence harness: extracts the pinned store Bitwarden CRX, applies the
# documented measurement normalizations, packs it into a fresh signed CRX3,
# installs it through the production chrome route on real macOS WebKit, and
# harvests what the channel log proves about real usage. Round 1 is pure
# census — the verdict only states the measurement completed.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
. "$ROOT/scripts/real-harness-lock.sh"
mybro_real_harness_lock_acquire

PORT=18083
TMPDIR_BW=$(mktemp -d /tmp/mybro-webext-bitwarden.XXXXXX)
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  chmod -R u+w "$TMPDIR_BW" 2>/dev/null || true
  rm -rf "$TMPDIR_BW"
  mybro_real_harness_lock_release
}
trap cleanup EXIT INT TERM

STORE_CRX="${MYBRO_BITWARDEN_CRX:-/tmp/bitwarden.crx}"
if [ ! -f "$STORE_CRX" ]; then
  echo "pinned Bitwarden CRX missing at $STORE_CRX" >&2
  echo "expected the Chrome Web Store package (measured: version 2026.11.2)" >&2
  exit 1
fi

# Extract the store package and apply the measurement normalizations. Each
# transformation is documented in the harness annex entry; they are fixture
# preparation, never a weakening of any production validation.
python3 - "$STORE_CRX" "$TMPDIR_BW/tree" <<'PYEOF'
import json, os, sys, zipfile

store_crx, dst = sys.argv[1], sys.argv[2]
# The CRX header is prefix junk to the zip reader: the archive structure is
# self-locating from the tail, so zipfile opens the file as-is.
with zipfile.ZipFile(store_crx) as archive:
    archive.extractall(dst)

mpath = os.path.join(dst, "manifest.json")
manifest = json.load(open(mpath))
# Normalization 1: strip file-scheme content-script matches. mybro rejects
# file: access fail-closed as a deliberate security boundary; removing the
# entries degrades autofill on file:// pages only. The product question of
# file support stays open — this is measurement preparation, not a decision.
for script in manifest.get("content_scripts", []):
    if "matches" in script:
        script["matches"] = [m for m in script["matches"] if not m.startswith("file:")]
    if "exclude_matches" in script:
        script["exclude_matches"] = [m for m in script["exclude_matches"] if not m.startswith("file:")]
json.dump(manifest, open(mpath, "w"))

# Normalization 2: drop sourcemaps. The chrome-route extraction excludes
# them by design in either case, so the runtime never sees them — removing
# them here is byte-identical at runtime and halves the pack/install IO.
import glob
for sourcemap in glob.glob(os.path.join(dst, "**", "*.map"), recursive=True):
    os.remove(sourcemap)
print("normalized tree ready", file=sys.stderr)
PYEOF

(cd "$ROOT/ext/mybro-native" && cargo run --quiet --example crx-pack -- \
  "$TMPDIR_BW/tree" \
  "$TMPDIR_BW/bitwarden.crx" 250) || {
  echo "crx-pack failed" >&2
  exit 1
}

cat >"$TMPDIR_BW/server.py" <<'PYSERVER'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.parse
import os

PORT = 18083

LOGIN_PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>LOGIN-PROBE</title></head>
<body><form action="/login" method="post">
<input type="text" name="username" id="username" autocomplete="username">
<input type="password" name="password" id="password" autocomplete="current-password">
<button type="submit">sign in</button>
</form></body></html>"""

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
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/login-probe":
            self._send(200, LOGIN_PAGE, "text/html; charset=utf-8")
        else:
            self._send(404, "not found")

    def do_POST(self):
        self._send(200, "ok")

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
PYSERVER

python3 "$TMPDIR_BW/server.py" &
SERVER_PID=$!
sleep 0.5

export MYBRO_WEBEXTENSION_TEST_FIXTURE="$ROOT/ext/mybro-native/test-fixtures/webextension-mv3"
export MYBRO_WEBEXTENSION_TEST_STATE_DIR="$TMPDIR_BW/state"
# The chrome-route install path reads this exactly like the probe harness
# does; the variable names a CRX path, whatever the package inside.
export MYBRO_CHROME_PROBE_CRX="$TMPDIR_BW/bitwarden.crx"
export MYBRO_BITWARDEN_TEST_PAGE="http://127.0.0.1:$PORT/login-probe"

cd "$ROOT"
nsh test --target macos mybro-webext-bitwarden.test.tsx
