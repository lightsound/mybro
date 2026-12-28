#!/usr/bin/env python3
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED = {".git", ".nsh", ".fallow", "node_modules", "target"}
SOURCE_SUFFIXES = {".ts", ".tsx", ".rs", ".js", ".jsx", ".mjs", ".cjs"}

FORBIDDEN_MARKERS = [
    "@ts-ignore",
    "@ts-expect-error",
    "eslint-disable",
    "fallow-ignore",
    "#[allow(clippy",
    "#[expect(clippy",
    "#![allow(",
]

# An explicit `any`, wherever a type can stand: after a colon, in type
# arguments, unions and arrays, and after `as`. src has none. The tests and
# harnesses at the root still do, on this many lines: the number only goes down.
EXPLICIT_ANY = re.compile(
    r":\s*any\b(?!\s*[(.])|(?:[<|&(,=\[]|\bas|\bis|\bextends|\bkeyof|=>)\s*any\b(?!\s*[:(.=?])"
)
COMMENT_OR_STRING = re.compile(
    r"//[^\n]*|/\*.*?\*/|\"(?:\\.|[^\"\\\n])*\"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`", re.S
)
MAX_TEST_ANY_LINES = 336

# ext/mybro-native/Cargo.toml turns lints off only in its [lints] tables: nine
# for good, each with its reason. That list does not grow.
MAX_ALLOWED_LINTS = 9

violations = []
test_any_lines = 0


def explicit_any_lines(text):
    # Comments and strings are blanked first, so the word in prose does not count.
    code = COMMENT_OR_STRING.sub(lambda match: re.sub(r"[^\n]", " ", match.group(0)), text)
    return [number for number, line in enumerate(code.splitlines(), 1) if EXPLICIT_ANY.search(line)]


def source_files():
    for path in ROOT.rglob("*"):
        if not path.is_file() or path.suffix not in SOURCE_SUFFIXES:
            continue
        if any(part in EXCLUDED for part in path.relative_to(ROOT).parts):
            continue
        yield path


for path in source_files():
    rel = path.relative_to(ROOT)
    text = path.read_text(encoding="utf-8", errors="replace")
    for marker in FORBIDDEN_MARKERS:
        for line_number, line in enumerate(text.splitlines(), 1):
            if marker in line:
                violations.append(f"{rel}:{line_number}: forbidden suppression marker {marker!r}")

    if path.suffix in {".ts", ".tsx"} and rel.parts[0] != "src":
        test_any_lines += len(explicit_any_lines(text))

    if rel.parts[0] == "src" and path.suffix in {".ts", ".tsx"}:
        for line_number in explicit_any_lines(text):
            violations.append(f"{rel}:{line_number}: production app code must not use `any`; type the boundary instead")
        if "fs/promises" in text and re.search(
            r"\b(writeFile|appendFile|mkdir|rename|rm|unlink)\s*\(", text
        ):
            violations.append(
                f"{rel}: app code must not write persistent data through capability-sandboxed fs/promises; use the native module boundary"
            )
        if re.search(r"\.\s*toString\(\)\s*\}\s*\)\s*\(window\)", text):
            violations.append(
                f"{rel}: injected installers must use serializedInstallerSource so coverage instrumentation cannot reach the page"
            )

manifest = ROOT / "ext/mybro-native/Cargo.toml"
allowed_lints = [
    line for line in manifest.read_text(encoding="utf-8").splitlines() if re.match(r'^[a-z_]+ = "allow"', line)
]
if len(allowed_lints) > MAX_ALLOWED_LINTS:
    violations.append(
        f"{manifest.relative_to(ROOT)}: {len(allowed_lints)} lints are allowed, the ceiling is {MAX_ALLOWED_LINTS}; "
        "fix the code instead of allowing a lint, and lower the ceiling when a line goes"
    )

if test_any_lines > MAX_TEST_ANY_LINES:
    violations.append(
        f"tests and harnesses use `any` on {test_any_lines} lines, the ceiling is {MAX_TEST_ANY_LINES}; "
        "type the value instead, and lower the ceiling when a line goes"
    )

if violations:
    print("static guardrails failed:", file=sys.stderr)
    for violation in violations:
        print(f"  {violation}", file=sys.stderr)
    sys.exit(1)

print("static guardrails pass")
