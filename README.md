# MyBro

MyBro is a local-only macOS browser built as an NSH mixed app: a TypeScript browser shell plus the Rust native module in `ext/mybro-native`.

## Find the right entry point

Run:

```sh
scripts/verify.sh map
```

The map connects high-churn features to their TypeScript/native implementation boundaries and to the verification lane that exercises them.

## Verify

```sh
bun install
scripts/verify.sh quick       # static guardrails, rustfmt, cargo shear/dupes, nsh check, fallow (whole project + diff audit)
scripts/verify.sh test        # headless behavior suite with JUnit evidence
scripts/verify.sh coverage    # headless suite with LCOV evidence
scripts/verify.sh ci          # the CI lane
```

Verification logs and machine-readable artifacts are written under `.nsh/verification/`.

Real macOS evidence harnesses are separate because they drive real windows, WebKit, Keychain-adjacent code and loopback fixtures:

```sh
scripts/verify.sh real-webview
scripts/verify.sh real-multiwindow
scripts/verify.sh real-webextension
scripts/verify.sh real-preflight   # serial fail-fast local preflight across all three
```

Those wrappers share `scripts/real-harness-lock.sh`; concurrent harness invocations fail immediately instead of corrupting window focus or fixture state. `real-preflight` runs the three wrappers one after another through the same lock-protected scripts (never in parallel) and stops at the first failure.

## Repository memory

- `AGENTS.md` is the routing authority for agent work. Its table points to the canonical measured annexes under `docs/agent/`; read the applicable annex before changing verification, platform behavior, security boundaries or feature status.
- `SPEC.md` describes the product direction.
- `DECISIONS.md` is a design-history log. Its early v0.1 sections are historical rather than current feature status; follow the caveat at the top of that file.

## License

This repository is visible source, not open source. All rights reserved — see [LICENSE](LICENSE). You may read the code, but you may not use, copy, modify, or redistribute it without prior written permission.
