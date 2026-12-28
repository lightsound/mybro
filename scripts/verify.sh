#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ARTIFACT_DIR=${MYBRO_VERIFY_ARTIFACTS:-$ROOT/.nsh/verification}
mkdir -p "$ARTIFACT_DIR"

usage() {
  cat <<'EOF'
usage: scripts/verify.sh <command>

commands:
  map                 print the feature/entry-point map
  guard               static guardrails, shell syntax, harness-lock self-test
  check               nsh check
  build               nsh build
  rust-fmt            cargo fmt --check for the native module
  rust-clippy         cargo clippy -D warnings for the native module
  rust-shear          cargo shear: unused or misplaced dependencies, unlinked files
  rust-dupes          cargo dupes: duplicated Rust beyond the ceilings in dupes.toml
  rust-test           cargo test for the native module
  test                headless NSH suite with JUnit evidence
  coverage            headless NSH suite with coverage evidence
  fallow              fallow over the whole project (dead code, duplication, health), then
                      fallow audit and fallow security over the diff (FALLOW_BASE
                      overrides the base ref, default HEAD)
  quick               guard + rust-fmt + rust-shear + rust-dupes + check + fallow
  checks              guard + rust gates (fmt, shear, dupes, clippy, test) + check + build + fallow
  ci                  checks + test + coverage; CI runs the three side by side
  all                 alias for ci
  real-webview        real macOS webview/TLS/vault/content-blocking harness
  real-multiwindow    real macOS multi-window/popup harness
  real-webextension   real macOS WKWebExtension two-process harness
  real-webext-chrome  real macOS chrome-route shim/magic-channel harness
  real-preflight      all four real macOS harnesses serially, fail-fast

artifacts are written to .nsh/verification (override with MYBRO_VERIFY_ARTIFACTS)
MYBRO_TEST_JOBS sets how many test files run at once (default 4)
MYBRO_CRATE_TESTS=elsewhere leaves mybro-native's cargo tests out of test and
coverage; only for CI, where the checks lane runs them
EOF
}

print_log() {
  lines=$(wc -l <"$1" | tr -d ' ')
  if [ "$lines" -le 160 ]; then
    cat "$1"
  else
    echo "[showing last 120 of $lines lines; full log: $1]"
    tail -120 "$1"
  fi
}

run_step() {
  name=$1
  shift
  log="$ARTIFACT_DIR/$name.log"
  printf '\n== %s ==\n' "$name"
  set +e
  (cd "$ROOT" && "$@") >"$log" 2>&1
  status=$?
  set -e
  print_log "$log"
  if [ "$status" -eq 0 ]; then
    echo "VERIFY $name PASS"
  else
    echo "VERIFY $name FAIL ($status); log: $log" >&2
    exit "$status"
  fi
}

guard() {
  run_step static-guardrails python3 scripts/check-static-guardrails.py
  run_step shell-syntax sh -c 'for file in scripts/real-harness-lock.sh scripts/test-real-harness-lock.sh scripts/verify.sh scripts/nsh-rust-lock.sh scripts/ci-bin/cargo mybro-webview.tls-test.sh mybro-multiwindow-real.test.sh mybro-webextension.test.sh mybro-webext-chrome.test.sh; do sh -n "$file"; done'
  run_step harness-lock sh scripts/test-real-harness-lock.sh
}

print_map() {
  cat <<'EOF'
MyBro feature/entry-point map

browser shell
  App.tsx                    application menu, quit/reopen, declarative main window
  src/browser-window.tsx     per-window chrome, command routing, viewport composition
  src/store.ts               tab/space/dock mutation verbs (highest-churn edit surface)
  src/state.ts               entities and root signals
  src/tree.ts                pure dock-layout tree operations
  src/persist.ts             session snapshot, single-shape validation, incognito scrubbing
  windows-properties.test.ts seeded ownership/layout/persistence invariants

windows and close protection
  src/windows.ts             window registry, tab ownership, layout normalization
  src/window-lifecycle.tsx   open/close/reopen lifecycle
  src/closeflow.ts           beforeunload batch state machine
  closeflow-properties.test.ts
                              seeded closeflow model/property invariants
  ext/mybro-native/src/webview/close_probe.rs
                              native beforeunload probe

web platform surface
  src/panels/mybro-webview.tsx
                              TypeScript wrapper/event boundary for the native webview
  ext/mybro-native/src/webview.rs and webview/
                              WKWebView component, dialogs, downloads, popups, permissions
  src/webnav.ts              navigation/context-menu bridge
  src/injectedscript.ts      coverage-safe serialization for document-start installers

password vault
  src/vaultcapture.ts        document-start capture/fill shim (plaintext only on page-native bridge)
  ext/mybro-native/src/vault.rs
                              origin canonicalization, keychain, owner-auth policy
  ext/mybro-native/src/webview/vault.rs
                              webview integration and metadata-only events

extensions
  src/extensions.ts + src/panels/extensions.tsx
                              consent UI and management panel
  ext/mybro-native/src/extensions.rs
                              WKWebExtension controller/adapters
  ext/mybro-native/src/ext_package.rs
                              MV3 package validation
  ext/mybro-native/src/extension_store.rs
                              atomic install records, staging, package slots

other verticals
  src/contentblocking*.ts <-> ext/.../webview/content_blocking.rs, filter_convert.rs
  src/dnd.ts + src/panels/{tabs,favorites,viewport}.tsx
  src/downloads.ts/history.ts/sitesettings.ts/media.ts/zoom.ts

verification
  scripts/verify.sh quick    fast static/type/diff gate
  scripts/verify.sh test     headless behavior suite
  scripts/verify.sh coverage headless behavior suite plus LCOV
  scripts/verify.sh real-*   individual serialized real-macOS evidence harnesses
  scripts/verify.sh real-preflight
                              serial fail-fast local preflight across all three
                              real-macOS harnesses; each wrapper still uses the
                              shared harness lock and no harnesses run in parallel
EOF
}

rust_fmt() {
  run_step rust-fmt cargo fmt --manifest-path ext/mybro-native/Cargo.toml --check
}

rust_clippy() {
  run_step rust-clippy cargo clippy --manifest-path ext/mybro-native/Cargo.toml --locked --all-targets -- -D warnings
}

rust_test() {
  run_step rust-test cargo test --manifest-path ext/mybro-native/Cargo.toml --locked
}

# Both are cargo subcommands that do not come with Rust. CI pins the versions
# in .github/workflows/verify.yml.
require_cargo_tool() {
  if ! command -v "cargo-$1" >/dev/null 2>&1; then
    echo "cargo-$1 is not installed: cargo install --locked cargo-shear cargo-dupes" >&2
    exit 1
  fi
}

rust_shear() {
  require_cargo_tool shear
  run_step rust-shear cargo shear --locked --deny-warnings --check-test-targets ext/mybro-native
}

rust_dupes() {
  require_cargo_tool dupes
  run_step rust-dupes cargo dupes --path ext/mybro-native check
}

check() {
  run_step check nsh check
}

build() {
  run_step build nsh build
}

nsh_test() {
  if [ "${MYBRO_CRATE_TESTS:-}" = elsewhere ]; then
    # nsh takes $CARGO before the cargo on PATH.
    env -u CARGO PATH="$ROOT/scripts/ci-bin:$PATH" nsh test "$@"
  else
    nsh test "$@"
  fi
}

headless_test() {
  run_step headless-test nsh_test --junit "$ARTIFACT_DIR/headless-junit.xml" -j "${MYBRO_TEST_JOBS:-4}"
}

coverage_test() {
  run_step coverage-test nsh_test --coverage --junit "$ARTIFACT_DIR/coverage-junit.xml" -j "${MYBRO_TEST_JOBS:-4}"
  if [ -f "$ROOT/.nsh/coverage/lcov.info" ]; then
    cp "$ROOT/.nsh/coverage/lcov.info" "$ARTIFACT_DIR/lcov.info"
    echo "coverage artifact: $ARTIFACT_DIR/lcov.info"
  fi
}

fallow_project() {
  # The whole project against the committed baselines. A baseline entry that
  # no longer matches a finding fails, and so does one the base ref does not
  # have, so the baselines can only shrink.
  fallow_base=${FALLOW_BASE:-HEAD}
  run_step fallow-dead-code bunx fallow dead-code --fail-on-stale-baseline --fail-on-baseline-growth --baseline-base "$fallow_base" --format compact --quiet
  run_step fallow-health bunx fallow health --complexity --coverage-gaps --fail-on-stale-baseline --fail-on-baseline-growth --baseline-base "$fallow_base" --format compact --quiet
  # Duplication is held to duplication.threshold, the share of duplicated
  # lines, rather than to a baseline; fallow audit gates the clones a change adds.
  run_step fallow-duplication bunx fallow duplication --no-findings-gate --format compact --quiet
}

fallow_audit() {
  fallow_project
  run_step fallow-audit bunx fallow audit --base "${FALLOW_BASE:-HEAD}" --format compact --quiet
  # fallow security keeps no baseline, so it gates the lines a change touches.
  run_step fallow-security bunx fallow security --gate new --changed-since "${FALLOW_BASE:-HEAD}" --quiet
}

quick() {
  guard
  rust_fmt
  rust_shear
  rust_dupes
  check
  fallow_audit
}

checks() {
  guard
  rust_fmt
  rust_shear
  rust_dupes
  check
  build
  rust_clippy
  rust_test
  fallow_audit
}

ci() {
  checks
  headless_test
  coverage_test
}

real_preflight() {
  # Deliberately sequential and fail-fast: each wrapper acquires and releases
  # the shared real-harness lock around its own fixture, and run_step exits
  # before the next harness when a leg fails.
  run_step real-webview ./mybro-webview.tls-test.sh
  run_step real-multiwindow ./mybro-multiwindow-real.test.sh
  run_step real-webextension ./mybro-webextension.test.sh
  run_step real-webext-chrome ./mybro-webext-chrome.test.sh
}

command=${1:-}
case "$command" in
  map) print_map ;;
  guard) guard ;;
  check) check ;;
  build) build ;;
  rust-fmt) rust_fmt ;;
  rust-clippy) rust_clippy ;;
  rust-shear) rust_shear ;;
  rust-dupes) rust_dupes ;;
  rust-test) rust_test ;;
  test) headless_test ;;
  coverage) coverage_test ;;
  fallow) fallow_audit ;;
  quick) quick ;;
  checks) checks ;;
  ci) ci ;;
  all) ci ;;
  real-webview) run_step real-webview ./mybro-webview.tls-test.sh ;;
  real-multiwindow) run_step real-multiwindow ./mybro-multiwindow-real.test.sh ;;
  real-webextension) run_step real-webextension ./mybro-webextension.test.sh ;;
  real-webext-chrome) run_step real-webext-chrome ./mybro-webext-chrome.test.sh ;;
  real-preflight) real_preflight ;;
  -h|--help|help) usage ;;
  *)
    usage >&2
    exit 2
    ;;
esac
