#!/bin/sh
# Pins the dependency versions of the Cargo workspaces nsh generates.
#
# nsh 0.10.1 ignores ext/mybro-native/Cargo.lock when it creates .nsh/rust and
# .nsh/rust-describe, so a fresh checkout resolves the newest crates.io versions
# and a release of one shared crate recompiles most of a warm CI cache. nsh never
# replaces a lock that already exists. See docs/agent/verification.md.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PINNED=$ROOT/nsh-rust.lock

# Path crates carry no source; their entries differ between the two workspaces.
registry_packages() {
  awk '
    /^\[\[package\]\]/ { name = ""; version = "" }
    /^name = /    { name = $3 }
    /^version = / { version = $3 }
    /^source = /  { print name, version, $3 }
  ' "$1" | sort
}

seed() {
  for dir in rust rust-describe; do
    lock=$ROOT/.nsh/$dir/Cargo.lock
    if [ -e "$lock" ]; then
      echo "kept existing .nsh/$dir/Cargo.lock"
    else
      mkdir -p "$ROOT/.nsh/$dir"
      cp "$PINNED" "$lock"
      echo "seeded .nsh/$dir/Cargo.lock"
    fi
  done
}

check() {
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  registry_packages "$PINNED" >"$tmp/pinned"
  status=0
  for dir in ${1:-rust rust-describe}; do
    lock=$ROOT/.nsh/$dir/Cargo.lock
    if [ ! -f "$lock" ]; then
      echo ".nsh/$dir/Cargo.lock is missing: run nsh check and nsh test first" >&2
      status=1
      continue
    fi
    # nsh-rust.lock is .nsh/rust's own lock, so that one must be the same file:
    # nsh fingerprints it before a build that may change it, and would then not
    # accept the saved test runner again.
    registry_packages "$lock" >"$tmp/$dir"
    if diff "$tmp/pinned" "$tmp/$dir" &&
      { [ "$dir" != rust ] || diff "$PINNED" "$lock"; }; then
      echo ".nsh/$dir/Cargo.lock matches nsh-rust.lock"
    else
      echo ".nsh/$dir/Cargo.lock differs from nsh-rust.lock: run scripts/nsh-rust-lock.sh update and commit the result" >&2
      status=1
    fi
  done
  return "$status"
}

update() {
  manifest=$ROOT/.nsh/rust/Cargo.toml
  if [ ! -f "$manifest" ]; then
    echo ".nsh/rust/Cargo.toml is missing: run nsh test first" >&2
    exit 1
  fi
  # Start from the crate's own lock so both target directories agree.
  cp "$ROOT/ext/mybro-native/Cargo.lock" "$ROOT/.nsh/rust/Cargo.lock"
  cargo metadata --format-version 1 --manifest-path "$manifest" >/dev/null
  cp "$ROOT/.nsh/rust/Cargo.lock" "$PINNED"
  mkdir -p "$ROOT/.nsh/rust-describe"
  cp "$PINNED" "$ROOT/.nsh/rust-describe/Cargo.lock"
  echo "updated nsh-rust.lock"
}

case "${1:-}" in
  seed) seed ;;
  check) check "${2:-}" ;;
  update) update ;;
  *)
    echo "usage: scripts/nsh-rust-lock.sh seed|check [rust|rust-describe]|update" >&2
    exit 2
    ;;
esac
