# MyBro agent routing

This file routes agents to the canonical operational memory. The annexes in `docs/agent/` are authoritative measured knowledge, not background prose: do not summarize them away, weaken their non-claims, or replace them with inference. If new measurements change behavior, update the relevant annex with the evidence and preserve honest caveats.

## Mandatory global rules

- Start with `scripts/verify.sh map` when choosing implementation and verification boundaries, then read every annex listed for the task before editing.
- Never weaken verification: no new suppression markers or clippy allows (the list of lints `ext/mybro-native/Cargo.toml` turns off never grows, the two `.fallow-*-baseline.json` files only shrink, the duplication ceilings in `ext/mybro-native/dupes.toml` and `.fallowrc.jsonc`'s `duplication.threshold` only go down, and so does the ceiling on `any` in tests, `MAX_TEST_ANY_LINES` in `scripts/check-static-guardrails.py`), no `fallow --brief` as a gate, no deleting tests, and no relaxing static guardrails to make a lane pass.
- Never overclaim support, security, persistence, or harness evidence. The exact non-claims in the annexes are product boundaries.
- Never bypass `scripts/real-harness-lock.sh` or run real macOS harnesses concurrently.
- Treat credential-secret handling as a hard security boundary. Read the password-vault annex before touching any credential-adjacent path.

## Verification entry points

- `scripts/verify.sh quick` — normal fast pre-handoff lane.
- `scripts/verify.sh ci` — exact CI lane for merge-critical or broad changes.
- `scripts/verify.sh test` / `scripts/verify.sh coverage` — headless evidence lanes.
- `scripts/verify.sh real-webview`, `scripts/verify.sh real-multiwindow`, `scripts/verify.sh real-webextension` — serialized real-macOS evidence harnesses, only when the task requires that evidence.

Verification artifacts are written under `.nsh/verification/`. `docs/agent/verification.md` is authoritative for exact commands, harness behavior, fallow use, and Rust test-execution boundaries.

## Annex routing

| Task surface | Required reading |
| --- | --- |
| Verification scripts, CI, fallow, static guardrails, headless tests, or real harnesses | `docs/agent/verification.md` |
| Tab/window close, quit, `beforeunload`, popup close, sleep, auto-sleep, or favorite conversion | `docs/agent/closeflow.md` and `docs/agent/nsh-webkit-platform.md` |
| Password capture/save/fill, vault origins, keychain storage/ACLs, owner authentication, credential-adjacent webview code, or WebCrypto keychain prompts | `docs/agent/password-vault-keychain.md`; add `docs/agent/verification.md` for harness work |
| WKWebExtension install/consent/storage/layout/injection, package validation, API masking, mutation denials, or multi-extension behavior | `docs/agent/wkwebextension.md`; add `docs/agent/verification.md` for fixture or harness work |
| Native webview lifetime, `browserClose`/`Drop`, `fs/promises`, `process.dataDir`, `WKWebView` `drawsBackground`/KVC, or NSH capability assumptions | `docs/agent/nsh-webkit-platform.md` |
| Cross-cutting webview or platform work | `docs/agent/nsh-webkit-platform.md` plus every vertical annex touched by the change |

## Editing annexes

Move or update measured text only with evidence. If a caveat no longer holds, replace it with the new measurement and its exact scope; never delete a caveat merely because it is inconvenient. Do not duplicate detailed facts into this routing file; link to the canonical annex instead.
