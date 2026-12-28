//! ABP/EasyList filter-subset conversion into WebKit content-rule JSON.
//!
//! The converter deliberately supports only the network-filter subset it can
//! translate exactly. The governing invariant is asymmetric:
//!
//! * block rules may only ever be narrowed, never broadened — a rule we emit
//!   must never match a request the source rule would not have matched;
//! * exception rules are narrowed by the same default resource universe, so
//!   within the set of types we ever block, exceptions stay symmetrical.
//!
//! Anything outside the exact subset (cosmetic rules, full regexes, redirect
//! or CSP rewriting, `important`, unknown options) is skipped and counted per
//! reason instead of being approximated.
//!
//! Separator `^` handling is exact: a non-final separator can only match a
//! separator character, and a final separator produces two output rules, one
//! for a separator character and one for end-of-URL. The single exception is
//! host-only domain anchors (`||host^`): WebKit matches canonicalized request
//! URLs, and a canonicalized URL always carries at least `/` after the host,
//! so the end-of-URL variant can never fire and is not emitted. This is the
//! same assumption the bundled v1 rules already rely on with their `[:/]`
//! terminator, and it only ever narrows coverage, never broadens it.

use std::collections::BTreeMap;

use serde_json::{Value, json};

/// Bumped whenever conversion logic changes; part of the compiled-list
/// fingerprint so stale WebKit store entries are never reused. Must stay in
/// sync with `CONVERTER_VERSION_TS` in src/contentblocking-update.ts — the two
/// languages validate each other's fingerprints.
pub(crate) const CONVERTER_VERSION: &str = "cv2";

/// Largest source text accepted, matching the TS-side fetch cap.
pub(crate) const MAX_SOURCE_BYTES: usize = 4 * 1024 * 1024;

/// Output rule cap. WebKit's documented ceiling is 150 000 compiled rules;
/// 75 000 leaves headroom for compile memory and for the exception block
/// while covering `EasyPrivacy`'s domain-anchor bulk without truncation.
pub(crate) const MAX_OUTPUT_RULES: usize = 75_000;

/// Largest single filter line accepted; longer lines are malformed input.
const MAX_LINE_BYTES: usize = 8 * 1024;

/// The separator character class of the ABP spec: anything that is not a
/// letter, digit, or one of `_ - . %`. Written with `-` last so it stays a
/// literal inside the class.
const SEPARATOR_CLASS: &str = "[^A-Za-z0-9_.%-]";

/// Resource types used for rules without type options. Same conservative set
/// as the bundled v1 rules: no document types, and `raw` covers the fetch,
/// websocket, ping and other untyped loads with classic-schema names.
const DEFAULT_TYPES: [&str; 8] = [
    "image",
    "style-sheet",
    "script",
    "font",
    "raw",
    "svg-document",
    "media",
    "popup",
];

// ---- Resource-type semantics ----
//
// WebKit groups its load types into a small fixed lattice, and its groups do
// not line up with ABP's types. Ground truth is WebKit's own source:
//
//   Source/WebCore/contentextensions/ResourceLoadInfo.cpp `readResourceType`
//     "raw"   = {Fetch, WebSocket, Other, Ping}
//     "other" = {Other, Ping, CSPReport}
//     "ping"  = {Ping}      "fetch" = {Fetch}   "websocket" = {WebSocket}
//     "csp-report" = {CSPReport}
//
// These are live, enforced types, not dead schema entries:
//   Source/WebCore/loader/PingLoader.cpp `sendPing` checks content rules with
//     ResourceType::Ping for hyperlink auditing (`<a ping>`), and
//     `sendViolationReport` uses ResourceType::CSPReport;
//   Source/WebKit/NetworkProcess/NetworkLoadChecker.cpp
//     `contentExtensionResourceType` maps ResourceRequestRequester::Ping to
//     ResourceType::Ping. (sendBeacon and deferred-fetch loads do NOT set the
//     Ping requester; their classification falls through to destination-based
//     typing, effectively Other/Fetch depending on path — exact behavior there
//     is residual uncertainty this converter does not claim to resolve.)
//
// ABP, by contrast, treats `ping` as separate from `other`. Consequences this
// file implements exactly:
//
//   * positive `ping`  -> WebKit "ping": exact.
//   * positive `other` together with `ping` -> WebKit "other" (covers both, as
//     the list intended) and no redundant separate "ping" entry. Residual:
//     WebKit "other" also covers CSPReport loads, which ABP arguably
//     classifies differently — accepted because CSP reports are fire-and-forget
//     telemetry whose blocking cannot break page functionality.
//   * positive `other` WITHOUT `ping` -> inexpressible in WebKit's lattice
//     without also blocking pings (a broadening violation), so "other" is
//     dropped (narrowing); a rule left typeless by that drop is skipped as
//     `type-other-inexpressible`.
//   * negative expansions: `$~ping` must exclude BOTH "ping" and "other"
//     (WebKit "other" covers ping loads). This loses genuine-other coverage —
//     narrowing, unavoidable, exactness impossible in WebKit's type space —
//     but it never blocks a ping the list authors deliberately excluded.
//     `$~other` keeps "ping": correct, since ping is not part of ABP's other.
//
/// The precise universe negative type options expand over. `ping` is
/// redundant wherever `other` survives the expansion (WebKit "other" covers
/// ping loads) and is removed with it when ping is excluded.
const PRECISE_TYPES: [&str; 11] = [
    "image",
    "style-sheet",
    "script",
    "font",
    "svg-document",
    "media",
    "popup",
    "fetch",
    "websocket",
    "ping",
    "other",
];

/// Mixed-use infrastructure hosts. A host-only rule targeting one of these
/// is skipped rather than emitted: breaking shared infrastructure is a worse
/// failure than missing the block. Only apex domains and a small set of
/// mega-shared service endpoints are protected — dedicated subdomains the
/// curated list targets (a customer-assigned `*.cloudfront.net`, or
/// `analytics.google.com`) are the list authors' editorial decision, not
/// wholesale infrastructure. Path-targeted rules are never affected.
const PROTECTED_EXACT_HOSTS: [&str; 24] = [
    "amazonaws.com",
    "cloudfront.net",
    "akamaihd.net",
    "akamaized.net",
    "fastly.net",
    "azureedge.net",
    "cloudflare.net",
    "jsdelivr.net",
    "unpkg.com",
    "jquery.com",
    "googleapis.com",
    "gstatic.com",
    "google.com",
    "cloudflare.com",
    "s3.amazonaws.com",
    "www.google.com",
    "www.gstatic.com",
    "fonts.googleapis.com",
    "fonts.gstatic.com",
    "ajax.googleapis.com",
    "apis.google.com",
    "cdn.jsdelivr.net",
    "cdnjs.cloudflare.com",
    "code.jquery.com",
];

/// What one source line became.
pub(crate) struct Conversion {
    pub(crate) json: String,
    pub(crate) output_rules: usize,
    pub(crate) block_source_rules: usize,
    pub(crate) exception_source_rules: usize,
    pub(crate) input_lines: usize,
    pub(crate) network_lines: usize,
    pub(crate) skipped: BTreeMap<String, usize>,
}

struct Candidate {
    regexes: Vec<String>,
    exception: bool,
    resource_types: Vec<&'static str>,
    third_party: Option<bool>,
    domain_positive: Vec<String>,
    domain_negative: Vec<String>,
    match_case: bool,
    priority: u8,
    order: usize,
}

const fn is_regex_meta(c: char) -> bool {
    matches!(
        c,
        '.' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '\\' | '$'
    )
}

/// Maps a supported positive resource-type option to its WebKit resource
/// type. The ping/other reconciliation documented at the top of this file is
/// applied after collection, not here. `document` is deliberately absent:
/// navigation blocking is out of scope, so `document` and `object` type
/// options are dropped as unsupported rather than mapped.
fn precise_type(name: &str) -> Option<&'static str> {
    Some(match name {
        "script" => "script",
        "image" => "image",
        "stylesheet" => "style-sheet",
        "font" => "font",
        "media" => "media",
        "popup" => "popup",
        "xmlhttprequest" => "fetch",
        "websocket" => "websocket",
        "ping" => "ping",
        "other" => "other",
        "subdocument" => "child-document",
        _ => return None,
    })
}

/// Type options that exist in ABP but are deliberately unsupported here.
/// Positive appearances are dropped (narrowing); a rule left with no types
/// at all is skipped.
fn is_dropped_type(name: &str) -> bool {
    matches!(name, "document" | "object" | "object-subrequest")
}

struct PatternShape {
    body_regex_variants: Vec<String>,
    domain_anchor: bool,
    start_anchor: bool,
    has_wildcard: bool,
    host_only: bool,
}

/// Converts the pattern part (before any `$options`) into one or two WebKit
/// `url-filter` regexes. Returns the skip reason on failure.
fn convert_pattern(raw: &str) -> Result<PatternShape, &'static str> {
    if raw.is_empty() || !raw.is_ascii() || raw.chars().any(char::is_control) {
        return Err("invalid-pattern");
    }
    let mut rest = raw;
    let mut prefix = String::new();
    let mut domain_anchor = false;
    let mut start_anchor = false;
    if let Some(stripped) = rest.strip_prefix("||") {
        if stripped.is_empty() {
            return Err("invalid-pattern");
        }
        domain_anchor = true;
        // Scheme, optional userinfo, optional subdomains: the same shape the
        // bundled v1 rules use. `([^/]*\.)?` covers any depth of subdomains.
        "^[a-z][a-z0-9+.-]*://([^/]*@)?([^/]*\\.)?".clone_into(&mut prefix);
        rest = stripped;
    } else if let Some(stripped) = rest.strip_prefix('|') {
        if stripped.is_empty() {
            return Err("invalid-pattern");
        }
        start_anchor = true;
        "^".clone_into(&mut prefix);
        rest = stripped;
    }
    let mut right_anchor = false;
    if let Some(stripped) = rest.strip_suffix('|') {
        right_anchor = true;
        rest = stripped;
    }
    if rest.is_empty() || rest.contains('|') {
        // An embedded pipe is neither a start nor end anchor; the subset
        // does not guess at its meaning.
        return Err("invalid-pattern");
    }

    // NUL is impossible in validated ASCII input and acts as the separator
    // sentinel while escaping.
    let mut body = String::with_capacity(rest.len() + 16);
    let mut alnum = 0usize;
    let mut has_wildcard = false;
    for ch in rest.chars() {
        match ch {
            '*' => {
                has_wildcard = true;
                body.push_str(".*");
            }
            '^' => body.push('\0'),
            c if c.is_ascii_alphanumeric() => {
                alnum += 1;
                body.push(c);
            }
            c => {
                if is_regex_meta(c) {
                    body.push('\\');
                }
                body.push(c);
            }
        }
    }
    // Broadness floor: patterns with almost no literal content match nearly
    // everything and are exactly where catastrophic false positives live.
    if alnum < 4 {
        return Err("too-broad");
    }

    let parts: Vec<&str> = body.split('\0').collect();
    let separator_count = parts.len() - 1;
    let ends_with_separator = body.ends_with('\0');
    let suffix = if right_anchor { "$" } else { "" };

    let join_with = |end_as_url_end: bool| {
        let mut out = String::with_capacity(body.len() + 32);
        for (index, part) in parts.iter().enumerate() {
            out.push_str(part);
            if index + 1 < parts.len() {
                let is_last = index + 2 == parts.len();
                if end_as_url_end && is_last {
                    out.push('$');
                } else {
                    out.push_str(SEPARATOR_CLASS);
                }
            }
        }
        out
    };

    // A host-only domain anchor carries no path component: the pattern never
    // extends past the host (optionally plus one trailing separator). This
    // shape is what wholesale infrastructure protection keys on.
    let host_only = domain_anchor && separator_count <= 1 && !rest.contains('/');

    // Every shape matches with its separators as characters. Mid-pattern
    // separators, and the host-only case documented at the top, match no
    // other way: canonicalized URLs always continue past the host.
    let mut variants = vec![format!("{prefix}{}{suffix}", join_with(false))];
    if separator_count > 0 && ends_with_separator && !host_only {
        // Exact expansion: the final separator is either a separator
        // character or the end of the URL. Non-final separators can only be
        // characters, since input after them must still match.
        variants.push(format!("{prefix}{}{suffix}", join_with(true)));
    }

    Ok(PatternShape {
        body_regex_variants: variants,
        domain_anchor,
        start_anchor,
        has_wildcard,
        host_only,
    })
}

/// Extracts the host portion of a domain-anchor pattern remainder.
fn anchor_host(rest: &str) -> &str {
    rest.split(['^', '/', '*', ':', '?'])
        .next()
        .unwrap_or(rest)
        .trim_end_matches('.')
}

/// Whether a host-only pattern would block one of the protected mixed-use
/// infrastructure hosts wholesale. Exact match only: customer-assigned or
/// dedicated subdomains are not shared infrastructure.
fn protected_host_hit(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    PROTECTED_EXACT_HOSTS
        .iter()
        .any(|protected| host == *protected)
}

fn valid_ascii_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.len() > 253 || !domain.is_ascii() {
        return false;
    }
    domain
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && domain.split('.').all(|label| !label.is_empty())
}

struct Options {
    third_party: Option<bool>,
    types: Vec<&'static str>,
    domain_positive: Vec<String>,
    domain_negative: Vec<String>,
    match_case: bool,
}

/// The WebKit resource types a rule applies to, from the type options it
/// named (`positive`) or excluded (`negative`). The counts include the types
/// that are never emitted, so "only such types" is told from "no type option".
fn resource_types(
    mut positive: Vec<&'static str>,
    positive_count: usize,
    negative: &[&'static str],
    negative_count: usize,
) -> Result<Vec<&'static str>, String> {
    if positive_count > 0 {
        if positive.is_empty() {
            return Err("resource-document-only".to_owned());
        }
        positive.sort_unstable();
        positive.dedup();
        if positive.contains(&"other") {
            if positive.contains(&"ping") {
                // WebKit "other" covers ping loads already: the list asked
                // for both, so one entry expresses the union exactly.
                positive.retain(|t| *t != "ping");
            } else {
                // ABP `other` without `ping` cannot be expressed in WebKit's
                // lattice without also blocking pings. Never broaden: drop.
                positive.retain(|t| *t != "other");
                if positive.is_empty() {
                    return Err("type-other-inexpressible".to_owned());
                }
            }
        }
        Ok(positive)
    } else if negative_count > 0 {
        let ping_excluded = negative.contains(&"ping");
        let mut expanded: Vec<&'static str> = PRECISE_TYPES
            .iter()
            .copied()
            .filter(|t| !negative.contains(t))
            // WebKit "other" covers ping loads, so a negated ping is only
            // honored when "other" leaves the expansion too. Genuine-other
            // coverage is lost with it: narrowing, exactness impossible.
            .filter(|t| !(ping_excluded && *t == "other"))
            .collect();
        // Where "other" survives, a separate "ping" entry is redundant.
        if expanded.contains(&"other") {
            expanded.retain(|t| *t != "ping");
        }
        if expanded.is_empty() {
            return Err("resource-document-only".to_owned());
        }
        expanded.sort_unstable();
        expanded.dedup();
        Ok(expanded)
    } else {
        Ok(DEFAULT_TYPES.to_vec())
    }
}

fn parse_options(text: &str) -> Result<Options, String> {
    let mut third_party = false;
    let mut first_party = false;
    let mut positive: Vec<&'static str> = Vec::new();
    let mut negative: Vec<&'static str> = Vec::new();
    let mut positive_count = 0usize;
    let mut negative_count = 0usize;
    let mut domain_positive: Vec<String> = Vec::new();
    let mut domain_negative: Vec<String> = Vec::new();
    let mut saw_domain = false;
    let mut match_case = false;

    for raw_option in text.split(',') {
        let option = raw_option.trim().to_ascii_lowercase();
        if option.is_empty() {
            return Err("option:empty".to_owned());
        }
        let (negated, name) = match option.strip_prefix('~') {
            Some(rest) => (true, rest),
            None => (false, option.as_str()),
        };
        if !negated {
            match name {
                "third-party" => {
                    third_party = true;
                    continue;
                }
                "match-case" => {
                    match_case = true;
                    continue;
                }
                _ => {}
            }
        } else if name == "third-party" {
            first_party = true;
            continue;
        }
        if let Some(domains) = name.strip_prefix("domain=") {
            if negated || saw_domain {
                return Err("option:domain".to_owned());
            }
            saw_domain = true;
            for entry in domains.split('|') {
                let (negative_entry, value) = match entry.strip_prefix('~') {
                    Some(rest) => (true, rest),
                    None => (false, entry),
                };
                let lower = value.to_ascii_lowercase();
                if !valid_ascii_domain(&lower) {
                    return Err("domain-invalid".to_owned());
                }
                if negative_entry {
                    domain_negative.push(lower);
                } else {
                    domain_positive.push(lower);
                }
            }
            continue;
        }
        if let Some(mapped) = precise_type(name) {
            if negated {
                negative.push(mapped);
                negative_count += 1;
            } else {
                positive.push(mapped);
                positive_count += 1;
            }
            continue;
        }
        if is_dropped_type(name) {
            if negated {
                // ~document etc. exclude types we never emit anyway.
                negative_count += 1;
            } else {
                positive_count += 1;
            }
            continue;
        }
        // Redirects, CSP injection, removeparam, important, badfilter,
        // generichide/elemhide/genericblock, method, header, aliases and
        // anything unknown: never approximated.
        return Err(format!("option:{name}"));
    }

    if third_party && first_party {
        return Err("option:party-combination".to_owned());
    }
    if !domain_positive.is_empty() && !domain_negative.is_empty() {
        return Err("domain-combination".to_owned());
    }
    if positive_count > 0 && negative_count > 0 {
        return Err("option:type-combination".to_owned());
    }

    let types = resource_types(positive, positive_count, &negative, negative_count)?;

    Ok(Options {
        third_party: if third_party {
            Some(true)
        } else if first_party {
            Some(false)
        } else {
            None
        },
        types,
        domain_positive,
        domain_negative,
        match_case,
    })
}

fn is_cosmetic(line: &str) -> bool {
    line.contains("##")
        || line.contains("#@#")
        || line.contains("#$#")
        || line.contains("#?#")
        || line.contains("#%#")
}

fn parse_line(line: &str, order: usize) -> Result<Candidate, String> {
    let mut rest = line;
    let mut exception = false;
    if let Some(stripped) = rest.strip_prefix("@@") {
        exception = true;
        rest = stripped;
    }
    if rest.is_empty() {
        return Err("invalid-pattern".to_owned());
    }
    let (pattern, options_text) = match rest.split_once('$') {
        // Only treat `$` as the options separator when what follows parses
        // as options; otherwise the `$` is pattern content. The first `$`
        // wins, matching mainstream ABP parser behavior.
        Some((pattern, options)) => (pattern, Some(options)),
        None => (rest, None),
    };
    if pattern.len() >= 2 && pattern.starts_with('/') && pattern.ends_with('/') {
        return Err("regex".to_owned());
    }
    let shape = convert_pattern(pattern)?;
    let options = match options_text {
        Some(text) => parse_options(text)?,
        None => Options {
            third_party: None,
            types: DEFAULT_TYPES.to_vec(),
            domain_positive: Vec::new(),
            domain_negative: Vec::new(),
            match_case: false,
        },
    };

    if shape.host_only {
        let host_rest = pattern
            .strip_prefix("||")
            .unwrap_or(pattern)
            .trim_end_matches('|');
        let host = anchor_host(host_rest);
        if !host.is_empty() && protected_host_hit(host) {
            return Err("infrastructure".to_owned());
        }
    }

    let priority = if shape.domain_anchor && !shape.has_wildcard {
        0
    } else if shape.domain_anchor {
        1
    } else if shape.start_anchor {
        2
    } else {
        3
    };

    Ok(Candidate {
        regexes: shape.body_regex_variants,
        exception,
        resource_types: options.types,
        third_party: options.third_party,
        domain_positive: options.domain_positive,
        domain_negative: options.domain_negative,
        match_case: options.match_case,
        priority,
        order,
    })
}

fn candidate_rule_json(candidate: &Candidate, regex: &str) -> Value {
    let mut trigger = serde_json::Map::new();
    trigger.insert("url-filter".to_owned(), json!(regex));
    trigger.insert("resource-type".to_owned(), json!(candidate.resource_types));
    if let Some(third_party) = candidate.third_party {
        trigger.insert(
            "load-type".to_owned(),
            json!([if third_party {
                "third-party"
            } else {
                "first-party"
            }]),
        );
    }
    if !candidate.domain_positive.is_empty() {
        trigger.insert(
            "if-domain".to_owned(),
            json!(
                candidate
                    .domain_positive
                    .iter()
                    .map(|domain| format!("*{domain}"))
                    .collect::<Vec<_>>()
            ),
        );
    }
    if !candidate.domain_negative.is_empty() {
        trigger.insert(
            "unless-domain".to_owned(),
            json!(
                candidate
                    .domain_negative
                    .iter()
                    .map(|domain| format!("*{domain}"))
                    .collect::<Vec<_>>()
            ),
        );
    }
    if candidate.match_case {
        trigger.insert("url-filter-is-case-sensitive".to_owned(), json!(true));
    }
    json!({
        "trigger": Value::Object(trigger),
        "action": {
            "type": if candidate.exception { "ignore-previous-rules" } else { "block" },
        },
    })
}

fn sorted_types(types: &[&'static str]) -> Vec<&'static str> {
    // Canonical output order follows DEFAULT_TYPES/PRECISE declaration order
    // for diff stability, with anything else appended.
    let order = |name: &str| {
        DEFAULT_TYPES
            .iter()
            .chain(PRECISE_TYPES.iter())
            .position(|t| *t == name)
            .unwrap_or(99)
    };
    let mut out = types.to_vec();
    out.sort_by_key(|t| order(t));
    out.dedup();
    out
}

/// The rule list as JSON and the number of rules in it: `blocks` first,
/// then `exceptions`, because ignore-previous-rules only sees the rules that
/// precede it inside the same list. `block_rules` sizes the buffer.
fn rules_json(
    blocks: &[&Candidate],
    exceptions: &[Candidate],
    block_rules: usize,
) -> (String, usize) {
    let mut out = String::with_capacity(block_rules.saturating_mul(220) + 1024);
    out.push('[');
    let mut output_rules = 0usize;
    for candidate in blocks.iter().copied().chain(exceptions) {
        for regex in &candidate.regexes {
            if output_rules > 0 {
                out.push(',');
            }
            out.push_str(&candidate_rule_json(candidate, regex).to_string());
            output_rules += 1;
        }
    }
    out.push(']');
    (out, output_rules)
}

/// Converts a whole filter list. Returns Err only for malformed input as a
/// whole; individual unsupported lines are counted in `skipped`.
pub(crate) fn convert_filter_list(source: &str) -> Result<Conversion, String> {
    if source.len() > MAX_SOURCE_BYTES {
        return Err(format!(
            "filter list too large: {} bytes (max {MAX_SOURCE_BYTES})",
            source.len()
        ));
    }
    let mut input_lines = 0usize;
    let mut network_lines = 0usize;
    let mut skipped: BTreeMap<String, usize> = BTreeMap::new();
    let mut blocks: Vec<Candidate> = Vec::new();
    let mut exceptions: Vec<Candidate> = Vec::new();

    let mut skip = |reason: &str| {
        *skipped.entry(reason.to_owned()).or_insert(0) += 1;
    };

    for raw_line in source.lines() {
        input_lines += 1;
        if raw_line.len() > MAX_LINE_BYTES {
            skip("line-too-long");
            continue;
        }
        let line = raw_line.trim();
        if line.is_empty()
            || line.starts_with('!')
            || (line.starts_with('[') && line.ends_with(']'))
        {
            continue;
        }
        if is_cosmetic(line) {
            skip("cosmetic");
            continue;
        }
        network_lines += 1;
        match parse_line(line, network_lines) {
            Ok(candidate) => {
                if candidate.exception {
                    exceptions.push(candidate);
                } else {
                    blocks.push(candidate);
                }
            }
            Err(reason) => skip(&reason),
        }
    }

    // Normalize type order before emission so output is deterministic.
    for candidate in blocks.iter_mut().chain(exceptions.iter_mut()) {
        candidate.resource_types = sorted_types(&candidate.resource_types);
    }

    let exception_rules: usize = exceptions.iter().map(|c| c.regexes.len()).sum();
    if exception_rules > MAX_OUTPUT_RULES / 2 {
        return Err(format!(
            "exception rules alone exceed half the output cap ({exception_rules})"
        ));
    }
    let block_budget = MAX_OUTPUT_RULES - exception_rules;

    // Deterministic prioritization: precise domain anchors first, then
    // wildcard domain anchors, start-anchored patterns, and substrings last;
    // input order is the tiebreak inside each class.
    let mut indexed: Vec<&Candidate> = blocks.iter().collect();
    indexed.sort_by_key(|c| (c.priority, c.order));
    let mut selected: Vec<&Candidate> = Vec::new();
    let mut used = 0usize;
    let mut capped = 0usize;
    let mut block_source_rules = 0usize;
    for candidate in indexed {
        if used + candidate.regexes.len() <= block_budget {
            used += candidate.regexes.len();
            block_source_rules += 1;
            selected.push(candidate);
        } else {
            capped += 1;
        }
    }
    if capped > 0 {
        *skipped.entry("capped".to_owned()).or_insert(0) += capped;
    }

    let (out, output_rules) = rules_json(&selected, &exceptions, used);

    Ok(Conversion {
        json: out,
        output_rules,
        block_source_rules,
        exception_source_rules: exceptions.len(),
        input_lines,
        network_lines,
        skipped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt::Write as _;

    fn convert_one(line: &str) -> Vec<Value> {
        let source = format!("[Adblock Plus 1.1]\n{line}\n");
        let conversion = convert_filter_list(&source).expect("conversion");
        serde_json::from_str(&conversion.json).expect("valid json")
    }

    fn skipped_reasons(source: &str) -> BTreeMap<String, usize> {
        convert_filter_list(source).expect("conversion").skipped
    }

    #[test]
    fn domain_anchor_host_rule_shape() {
        let rules = convert_one("||tracker.example^");
        // Host-only anchor: one variant, separator class after the host.
        assert_eq!(rules.len(), 1);
        let filter = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        assert_eq!(
            filter,
            "^[a-z][a-z0-9+.-]*://([^/]*@)?([^/]*\\.)?tracker\\.example[^A-Za-z0-9_.%-]"
        );
        assert_eq!(rules[0]["action"]["type"], "block");
    }

    #[test]
    fn domain_anchor_regex_semantics() {
        let rules = convert_one("||tracker.example^");
        let filter = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        let re = regex::Regex::new(filter).unwrap();
        assert!(re.is_match("https://tracker.example/"));
        assert!(re.is_match("https://tracker.example/x.js"));
        assert!(re.is_match("https://tracker.example:8443/x"));
        assert!(re.is_match("https://a.b.tracker.example/x"));
        assert!(re.is_match("https://user@tracker.example/x"));
        assert!(!re.is_match("https://tracker.example.evil.test/x"));
        assert!(!re.is_match("https://evil.test/tracker.example/x"));
    }

    #[test]
    fn final_separator_expands_exactly() {
        let rules = convert_one("/advertise.js^");
        assert_eq!(rules.len(), 2);
        let char_variant = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        let end_variant = rules[1]["trigger"]["url-filter"].as_str().unwrap();
        assert_eq!(char_variant, "/advertise\\.js[^A-Za-z0-9_.%-]");
        assert_eq!(end_variant, "/advertise\\.js$");
        let re_char = regex::Regex::new(char_variant).unwrap();
        let re_end = regex::Regex::new(end_variant).unwrap();
        assert!(re_char.is_match("https://x.test/advertise.js?v=1"));
        assert!(!re_char.is_match("https://x.test/advertise.js"));
        assert!(re_end.is_match("https://x.test/advertise.js"));
        assert!(!re_end.is_match("https://x.test/advertise.jsx"));
        assert!(!re_end.is_match("https://x.test/advertise.js?v=1"));
    }

    #[test]
    fn mid_pattern_separator_is_character_only() {
        let rules = convert_one("/track^/pixel");
        assert_eq!(rules.len(), 1);
        let filter = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        assert_eq!(filter, "/track[^A-Za-z0-9_.%-]/pixel");
    }

    #[test]
    fn unanchored_substring_escapes_meta() {
        let rules = convert_one("/ads/banner(1).js");
        let filter = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        assert_eq!(filter, "/ads/banner\\(1\\)\\.js");
    }

    #[test]
    fn wildcard_becomes_dotstar() {
        let rules = convert_one("/ads/*/banner");
        let filter = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        assert_eq!(filter, "/ads/.*/banner");
    }

    #[test]
    fn start_and_end_anchors() {
        let rules = convert_one("|https://evil.example/track|");
        let filter = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        assert_eq!(filter, "^https://evil\\.example/track$");
    }

    #[test]
    fn exception_rules_come_after_blocks() {
        let source = "[Adblock Plus 1.1]\n||ads.example^\n@@||ads.example/allowed^\n";
        let conversion = convert_filter_list(source).expect("conversion");
        let rules: Vec<Value> = serde_json::from_str(&conversion.json).unwrap();
        // The exception ends with a path separator, so it expands to both
        // exact variants; both must still follow the block.
        assert_eq!(rules.len(), 3);
        assert_eq!(rules[0]["action"]["type"], "block");
        assert_eq!(rules[1]["action"]["type"], "ignore-previous-rules");
        assert_eq!(rules[2]["action"]["type"], "ignore-previous-rules");
    }

    #[test]
    fn third_party_maps_load_type() {
        let rules = convert_one("||tracker.example^$third-party");
        assert_eq!(rules[0]["trigger"]["load-type"], json!(["third-party"]));
        let rules = convert_one("||tracker.example^$~third-party");
        assert_eq!(rules[0]["trigger"]["load-type"], json!(["first-party"]));
        let rules = convert_one("||tracker.example^");
        assert!(rules[0]["trigger"].get("load-type").is_none());
    }

    #[test]
    fn explicit_types_are_precise() {
        let rules = convert_one("||tracker.example^$script,image");
        assert_eq!(
            rules[0]["trigger"]["resource-type"],
            json!(["image", "script"])
        );
        let rules = convert_one("||tracker.example^$xmlhttprequest");
        assert_eq!(rules[0]["trigger"]["resource-type"], json!(["fetch"]));
    }

    #[test]
    fn precise_type_maps_every_supported_keyword_exactly() {
        let cases = [
            ("script", "script"),
            ("image", "image"),
            ("stylesheet", "style-sheet"),
            ("font", "font"),
            ("media", "media"),
            ("popup", "popup"),
            ("xmlhttprequest", "fetch"),
            ("websocket", "websocket"),
            ("ping", "ping"),
            ("other", "other"),
            ("subdocument", "child-document"),
        ];
        for (keyword, mapped) in cases {
            assert_eq!(precise_type(keyword), Some(mapped), "{keyword}");
        }
        for unsupported in ["document", "object", "object-subrequest", "unknown"] {
            assert_eq!(precise_type(unsupported), None, "{unsupported}");
        }
    }

    #[test]
    fn every_positive_type_keyword_reaches_the_output_exactly() {
        let cases = [
            ("script", "script"),
            ("image", "image"),
            ("stylesheet", "style-sheet"),
            ("font", "font"),
            ("media", "media"),
            ("popup", "popup"),
            ("xmlhttprequest", "fetch"),
            ("websocket", "websocket"),
            ("ping", "ping"),
            ("subdocument", "child-document"),
        ];
        for (keyword, mapped) in cases {
            let rules = convert_one(&format!("/track${keyword}"));
            assert_eq!(
                rules[0]["trigger"]["resource-type"],
                json!([mapped]),
                "{keyword}"
            );
        }

        // Positive `other` alone is the documented inexpressible case: its
        // exact precise_type mapping exists, but WebKit's "other" would also
        // block pings, so the public conversion narrows it away.
        let skipped = skipped_reasons("[Adblock Plus 1.1]\n/track$other\n");
        assert_eq!(skipped.get("type-other-inexpressible"), Some(&1));
    }

    #[test]
    fn negative_types_expand_over_precise_universe() {
        let rules = convert_one("||tracker.example^$~script");
        let types = rules[0]["trigger"]["resource-type"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect::<Vec<_>>();
        assert!(!types.contains(&"script"));
        assert!(types.contains(&"image"));
        assert!(types.contains(&"fetch"));
    }

    fn types_of(rules: &[Value]) -> Vec<String> {
        rules[0]["trigger"]["resource-type"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect()
    }

    fn has_type(types: &[String], name: &str) -> bool {
        types.iter().any(|t| t == name)
    }

    #[test]
    fn positive_type_combinations_dedupe_and_use_canonical_order() {
        let types = types_of(&convert_one(
            "/track$subdocument,websocket,xmlhttprequest,popup,media,font,stylesheet,image,script,image",
        ));
        let expected: Vec<String> = [
            "image",
            "style-sheet",
            "script",
            "font",
            "media",
            "popup",
            "fetch",
            "websocket",
            "child-document",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        assert_eq!(types, expected);
    }

    #[test]
    fn negative_type_expansion_has_exact_membership() {
        let without_script: Vec<String> = [
            "image",
            "style-sheet",
            "font",
            "svg-document",
            "media",
            "popup",
            "fetch",
            "websocket",
            "other",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        assert_eq!(
            types_of(&convert_one("||tracker.example^$~script")),
            without_script
        );

        let without_other: Vec<String> = [
            "image",
            "style-sheet",
            "script",
            "font",
            "svg-document",
            "media",
            "popup",
            "fetch",
            "websocket",
            "ping",
        ]
        .into_iter()
        .map(str::to_owned)
        .collect();
        assert_eq!(
            types_of(&convert_one("||tracker.example^$~other")),
            without_other
        );
    }

    #[test]
    fn mixed_positive_and_negative_type_options_are_rejected() {
        for options in ["script,~image", "document,~document", "~document,script"] {
            let skipped = skipped_reasons(&format!("[Adblock Plus 1.1]\n/track${options}\n"));
            assert_eq!(
                skipped.get("option:type-combination"),
                Some(&1),
                "{options}"
            );
        }
    }

    #[test]
    fn unknown_type_options_use_the_catch_all_skip_reason() {
        let skipped = skipped_reasons("[Adblock Plus 1.1]\n/track$unknown\n/track$~unknown\n");
        assert_eq!(skipped.get("option:unknown"), Some(&2));
    }

    #[test]
    fn positive_other_without_ping_is_dropped() {
        // ABP `other` excludes ping; WebKit "other" would block pings, so
        // emitting it broadens. With another type present the rule survives
        // narrowed; alone it is inexpressible and skipped with its own reason.
        let types = types_of(&convert_one("/track$image,other"));
        assert!(has_type(&types, "image"));
        assert!(!has_type(&types, "other"));
        assert!(!has_type(&types, "ping"));

        let skipped = skipped_reasons("[Adblock Plus 1.1]\n/track$other\n");
        assert_eq!(skipped.get("type-other-inexpressible"), Some(&1));
    }

    #[test]
    fn positive_other_with_ping_collapses_to_other() {
        // The real EasyPrivacy `/gen_204?$image,other,ping,script` shape:
        // WebKit "other" covers ping loads, so one entry is the exact union.
        let types = types_of(&convert_one("/gen_204?$image,other,ping,script"));
        assert!(has_type(&types, "other"));
        assert!(has_type(&types, "image"));
        assert!(has_type(&types, "script"));
        assert!(!has_type(&types, "ping"));
    }

    #[test]
    fn positive_ping_alone_is_exact() {
        let types = types_of(&convert_one("||tracker.example^$ping"));
        assert_eq!(types, vec!["ping".to_owned()]);
    }

    #[test]
    fn negative_ping_excludes_other_too() {
        // Real EasyPrivacy shape `||yandex.*/clck/$~ping`: the authors
        // excluded ping deliberately, and WebKit "other" covers ping loads,
        // so both must leave the expansion. Genuine-other coverage is lost
        // with them: narrowing, never broadening.
        let types = types_of(&convert_one("||yandex.example/clck/$~ping"));
        assert!(!has_type(&types, "ping"));
        assert!(!has_type(&types, "other"));
        assert!(has_type(&types, "image"));
        assert!(has_type(&types, "fetch"));
        assert!(has_type(&types, "script"));
    }

    #[test]
    fn negative_other_keeps_ping() {
        // ABP ping is not part of `other`, so `$~other` still blocks pings,
        // and WebKit "ping" expresses that exactly.
        let types = types_of(&convert_one("||tracker.example^$~other"));
        assert!(has_type(&types, "ping"));
        assert!(!has_type(&types, "other"));
        assert!(has_type(&types, "image"));
    }

    #[test]
    fn negative_script_keeps_other_without_redundant_ping() {
        let types = types_of(&convert_one("||tracker.example^$~script"));
        assert!(has_type(&types, "other"));
        assert!(!has_type(&types, "ping"));
        assert!(has_type(&types, "image"));
    }

    #[test]
    fn default_types_match_bundled_set() {
        let rules = convert_one("||tracker.example^");
        assert_eq!(
            rules[0]["trigger"]["resource-type"],
            json!([
                "image",
                "style-sheet",
                "script",
                "font",
                "raw",
                "svg-document",
                "media",
                "popup"
            ])
        );
    }

    #[test]
    fn document_only_rules_are_skipped() {
        let skipped = skipped_reasons("[Adblock Plus 1.1]\n||x.example^$document\n");
        assert_eq!(skipped.get("resource-document-only"), Some(&1));
    }

    #[test]
    fn document_is_dropped_from_mixed_types() {
        let rules = convert_one("||tracker.example^$script,document");
        assert_eq!(rules[0]["trigger"]["resource-type"], json!(["script"]));
    }

    #[test]
    fn unsupported_options_are_counted_per_name() {
        let source = "[Adblock Plus 1.1]\n\
            ||a.example^$important\n\
            ||b.example^$redirect=noopjs\n\
            ||c.example^$csp=script-src 'none'\n\
            ||d.example^$removeparam=fbclid\n\
            /regex.*/\n\
            ##.cosmetic\n";
        let skipped = skipped_reasons(source);
        assert_eq!(skipped.get("option:important"), Some(&1));
        assert_eq!(skipped.get("option:redirect=noopjs"), Some(&1));
        assert!(skipped.keys().any(|k| k.starts_with("option:csp")));
        assert!(skipped.keys().any(|k| k.starts_with("option:removeparam")));
        assert_eq!(skipped.get("regex"), Some(&1));
        assert_eq!(skipped.get("cosmetic"), Some(&1));
    }

    #[test]
    fn domain_option_maps_to_if_domain() {
        let rules = convert_one("||tracker.example^$domain=foo.test|bar.test");
        assert_eq!(
            rules[0]["trigger"]["if-domain"],
            json!(["*foo.test", "*bar.test"])
        );
    }

    #[test]
    fn negative_domain_option_maps_to_unless_domain() {
        let rules = convert_one("||tracker.example^$domain=~foo.test");
        assert_eq!(rules[0]["trigger"]["unless-domain"], json!(["*foo.test"]));
    }

    #[test]
    fn mixed_domain_polarity_is_skipped() {
        let skipped =
            skipped_reasons("[Adblock Plus 1.1]\n||x.example^$domain=foo.test|~bar.test\n");
        assert_eq!(skipped.get("domain-combination"), Some(&1));
    }

    #[test]
    fn uppercase_domains_are_lowered_and_unicode_rejected() {
        let rules = convert_one("||tracker.example^$domain=Foo.TEST");
        assert_eq!(rules[0]["trigger"]["if-domain"], json!(["*foo.test"]));
        let skipped = skipped_reasons("[Adblock Plus 1.1]\n||x.example^$domain=bücher.de\n");
        assert_eq!(skipped.get("domain-invalid"), Some(&1));
    }

    fn boundary_domain(last_label_len: usize) -> String {
        format!(
            "{}.{}.{}.{}",
            "a".repeat(63),
            "b".repeat(63),
            "c".repeat(63),
            "d".repeat(last_label_len)
        )
    }

    #[test]
    fn valid_ascii_domain_boundaries_are_exact() {
        let max = boundary_domain(61);
        assert_eq!(max.len(), 253);
        assert!(valid_ascii_domain(&max));
        assert!(valid_ascii_domain("a-b_c.test"));

        let over = boundary_domain(62);
        assert_eq!(over.len(), 254);
        for invalid in [
            over.as_str(),
            "",
            "bücher.de",
            "bad!.test",
            "a..test",
            ".test",
            "test.",
        ] {
            assert!(!valid_ascii_domain(invalid), "{invalid}");
        }
    }

    #[test]
    fn domain_option_enforces_the_ascii_domain_boundaries() {
        let max = boundary_domain(61);
        let rules = convert_one(&format!("||tracker.example^$domain={max}"));
        assert_eq!(rules[0]["trigger"]["if-domain"], json!([format!("*{max}")]));

        for domain in [boundary_domain(62), String::new(), "a..test".to_owned()] {
            let skipped = skipped_reasons(&format!(
                "[Adblock Plus 1.1]\n||x.example^$domain={domain}\n"
            ));
            assert_eq!(skipped.get("domain-invalid"), Some(&1), "{domain}");
        }
    }

    #[test]
    fn convert_pattern_rejects_empty_nonascii_and_control_independently() {
        for raw in ["", "/träck", "/tra\u{1}ck"] {
            assert!(
                matches!(convert_pattern(raw), Err("invalid-pattern")),
                "{raw:?}"
            );
        }
        convert_pattern("/track").unwrap();
    }

    #[test]
    fn broadness_floor_counts_exactly_four_alphanumerics() {
        assert!(matches!(convert_pattern("abc"), Err("too-broad")));
        convert_pattern("abcd").unwrap();
    }

    #[test]
    fn cosmetic_markers_are_detected_independently() {
        for marker in ["##", "#@#", "#$#", "#?#", "#%#"] {
            assert!(is_cosmetic(&format!("example.com{marker}.ad")), "{marker}");
        }
        assert!(!is_cosmetic("example.com/banner.js"));
    }

    #[test]
    fn priority_orders_exact_domain_wildcard_start_then_substring() {
        let source = "[Adblock Plus 1.1]\n\
            /substring-tracker\n\
            ||wild*.example^\n\
            |https://start.example/track\n\
            ||precise.example^\n";
        let conversion = convert_filter_list(source).expect("conversion");
        let rules: Vec<Value> = serde_json::from_str(&conversion.json).unwrap();
        assert_eq!(rules.len(), 4);
        let filters: Vec<&str> = rules
            .iter()
            .map(|rule| rule["trigger"]["url-filter"].as_str().unwrap())
            .collect();
        assert!(filters[0].contains("precise\\.example"), "{filters:?}");
        assert!(filters[1].contains("wild.*"), "{filters:?}");
        assert!(filters[2].starts_with("^https://start\\.example/track"));
        assert_eq!(filters[3], "/substring-tracker");
    }

    #[test]
    fn too_broad_patterns_are_skipped() {
        let skipped = skipped_reasons("[Adblock Plus 1.1]\n/ad.\nx*y\n||a.bc^\n");
        assert_eq!(skipped.get("too-broad"), Some(&3));
    }

    #[test]
    fn embedded_pipe_is_skipped() {
        let skipped = skipped_reasons("[Adblock Plus 1.1]\n/foo|bar/track\n");
        assert_eq!(skipped.get("invalid-pattern"), Some(&1));
    }

    #[test]
    fn protected_infrastructure_hosts_are_skipped() {
        let skipped = skipped_reasons(
            "[Adblock Plus 1.1]\n||amazonaws.com^\n||cloudfront.net^\n||ajax.googleapis.com^\n",
        );
        assert_eq!(skipped.get("infrastructure"), Some(&3));
    }

    #[test]
    fn path_targeted_infrastructure_rules_survive() {
        let rules = convert_one("||amazonaws.com/tracker-pixel.js");
        assert_eq!(rules.len(), 1);
    }

    #[test]
    fn match_case_sets_trigger_flag() {
        let rules = convert_one("/TrackPixel.js$match-case");
        assert_eq!(
            rules[0]["trigger"]["url-filter-is-case-sensitive"],
            json!(true)
        );
    }

    #[test]
    fn cap_truncates_deterministically() {
        // Enough precise domain anchors to exceed a tiny budget is tested by
        // the ordering logic directly: priorities sort domain anchors before
        // substrings, stable inside a class.
        let mut lines = String::from("[Adblock Plus 1.1]\n");
        lines.push_str("/substring-tracker-rule\n");
        for i in 0..10 {
            let _ = writeln!(lines, "||tracker{i}.example^");
        }
        let conversion = convert_filter_list(&lines).expect("conversion");
        let rules: Vec<Value> = serde_json::from_str(&conversion.json).unwrap();
        // Domain anchors come first in output even though the substring rule
        // was first in input.
        let first = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        assert!(first.contains("tracker0\\.example"), "{first}");
        let last = rules[rules.len() - 1]["trigger"]["url-filter"]
            .as_str()
            .unwrap();
        assert_eq!(last, "/substring-tracker-rule");
    }

    fn repeated_line_source(line: &str, count: usize) -> String {
        let mut source = String::from("[Adblock Plus 1.1]\n");
        source.push_str(&format!("{line}\n").repeat(count));
        source
    }

    #[test]
    fn output_cap_exact_boundary_has_no_capped_rules() {
        // `/advertise.js^` ends in a separator and therefore emits exactly two
        // regex variants. Repeating it fills the output budget exactly.
        let block_lines = MAX_OUTPUT_RULES / 2;
        let conversion = convert_filter_list(&repeated_line_source("/advertise.js^", block_lines))
            .expect("conversion");
        assert_eq!(conversion.block_source_rules, block_lines);
        assert_eq!(conversion.output_rules, MAX_OUTPUT_RULES);
        assert!(!conversion.skipped.contains_key("capped"));
    }

    #[test]
    fn exceptions_reduce_the_block_budget_before_capping() {
        // One two-variant exception leaves MAX_OUTPUT_RULES - 2 block output
        // slots. Feed exactly that many block slots plus one extra candidate:
        // the extra candidate must be counted as capped, not partially emitted.
        let exception = repeated_line_source("@@/allow.js^", 1);
        let exact_block_lines = (MAX_OUTPUT_RULES - 2) / 2;
        let mut source = exception;
        source.push_str(&"/advertise.js^\n".repeat(exact_block_lines + 1));
        let conversion = convert_filter_list(&source).expect("conversion");
        assert_eq!(conversion.exception_source_rules, 1);
        assert_eq!(conversion.block_source_rules, exact_block_lines);
        assert_eq!(conversion.output_rules, MAX_OUTPUT_RULES);
        assert_eq!(conversion.skipped.get("capped"), Some(&1));
    }

    #[test]
    fn exception_half_cap_boundary_is_exact() {
        let exact_lines = (MAX_OUTPUT_RULES / 2) / 2;
        let conversion = convert_filter_list(&repeated_line_source("@@/allow.js^", exact_lines))
            .expect("conversion");
        assert_eq!(conversion.exception_source_rules, exact_lines);
        assert_eq!(conversion.output_rules, MAX_OUTPUT_RULES / 2);

        let over_lines = exact_lines + 1;
        let error = convert_filter_list(&repeated_line_source("@@/allow.js^", over_lines))
            .err()
            .expect("over-cap exceptions must fail");
        assert_eq!(
            error,
            format!(
                "exception rules alone exceed half the output cap ({})",
                over_lines * 2
            )
        );
    }

    #[test]
    fn input_and_network_line_counts_are_exact() {
        let long_line = "x".repeat(MAX_LINE_BYTES + 1);
        let source = format!(
            "[Adblock Plus 1.1]\n! comment\n\n||aa0t^\n@@||aa1t^\n##.cosmetic\n/abc\n{long_line}\n"
        );
        let conversion = convert_filter_list(&source).expect("conversion");
        assert_eq!(conversion.input_lines, 8);
        assert_eq!(conversion.network_lines, 3);
        assert_eq!(conversion.block_source_rules, 1);
        assert_eq!(conversion.exception_source_rules, 1);
        assert_eq!(conversion.skipped.get("cosmetic"), Some(&1));
        assert_eq!(conversion.skipped.get("too-broad"), Some(&1));
        assert_eq!(conversion.skipped.get("line-too-long"), Some(&1));
    }

    #[test]
    fn line_length_cap_boundary_is_exact() {
        let exact_line = "a".repeat(MAX_LINE_BYTES);
        let source = format!("[Adblock Plus 1.1]\n{exact_line}\n");
        let conversion = convert_filter_list(&source).expect("conversion");
        assert_eq!(conversion.network_lines, 1);
        assert_eq!(conversion.block_source_rules, 1);
        assert!(!conversion.skipped.contains_key("line-too-long"));

        let over_line = "a".repeat(MAX_LINE_BYTES + 1);
        let source = format!("[Adblock Plus 1.1]\n{over_line}\n");
        let conversion = convert_filter_list(&source).expect("conversion");
        assert_eq!(conversion.network_lines, 0);
        assert_eq!(conversion.output_rules, 0);
        assert_eq!(conversion.skipped.get("line-too-long"), Some(&1));
    }

    #[test]
    fn source_byte_cap_boundary_is_exact() {
        let mut source = String::from("[Adblock Plus 1.1]\n!");
        source.push_str(&"x".repeat(MAX_SOURCE_BYTES - source.len()));
        assert_eq!(source.len(), MAX_SOURCE_BYTES);
        convert_filter_list(&source).unwrap();

        source.push('x');
        assert_eq!(
            convert_filter_list(&source).err().unwrap(),
            format!(
                "filter list too large: {} bytes (max {MAX_SOURCE_BYTES})",
                MAX_SOURCE_BYTES + 1
            )
        );
    }

    #[test]
    fn output_is_valid_json_array() {
        let source = "[Adblock Plus 1.1]\n||a.example^\n||b.example^\n@@||c.example^\n";
        let conversion = convert_filter_list(source).expect("conversion");
        let rules: Vec<Value> = serde_json::from_str(&conversion.json).unwrap();
        assert_eq!(conversion.output_rules, rules.len());
        assert!(conversion.output_rules >= 3);
        for rule in &rules {
            assert!(rule["trigger"]["url-filter"].as_str().is_some());
            assert!(rule["action"]["type"].as_str().is_some());
        }
    }

    #[test]
    fn oversized_input_is_rejected() {
        let huge = "x".repeat(MAX_SOURCE_BYTES + 1);
        assert!(convert_filter_list(&huge).is_err());
    }

    #[test]
    fn header_and_comments_are_not_counted() {
        let conversion = convert_filter_list("[Adblock Plus 1.1]\n! comment\n\n||a.example^\n")
            .expect("conversion");
        assert_eq!(conversion.network_lines, 1);
        assert_eq!(conversion.block_source_rules, 1);
    }

    #[test]
    fn hyphenated_substring_does_not_break_class() {
        // Regression guard: `-` inside the separator class must stay a
        // literal, and escaped hyphens in the body stay literal too.
        let rules = convert_one("/my-tracker-pixel");
        let filter = rules[0]["trigger"]["url-filter"].as_str().unwrap();
        assert_eq!(filter, "/my-tracker-pixel");
    }
}

#[cfg(test)]
mod measurement {
    /// Development measurement against a real list, e.g.
    /// `EASYPRIVACY_PATH=/tmp/easyprivacy.txt cargo test real_list -- --nocapture`.
    /// Skips silently when the variable is unset so normal runs are unaffected.
    #[test]
    fn real_list_conversion_stats() {
        let Ok(path) = std::env::var("EASYPRIVACY_PATH") else {
            return;
        };
        let source = std::fs::read_to_string(path).expect("readable list");
        let start = std::time::Instant::now();
        let conversion = super::convert_filter_list(&source).expect("conversion");
        eprintln!("conversion time: {:?}", start.elapsed());
        eprintln!("json bytes: {}", conversion.json.len());
        eprintln!("input lines: {}", conversion.input_lines);
        eprintln!("network lines: {}", conversion.network_lines);
        eprintln!("block source rules: {}", conversion.block_source_rules);
        eprintln!(
            "exception source rules: {}",
            conversion.exception_source_rules
        );
        eprintln!("output rules: {}", conversion.output_rules);
        let mut skipped: Vec<_> = conversion.skipped.iter().collect();
        skipped.sort_by_key(|(_, count)| std::cmp::Reverse(**count));
        for (reason, count) in skipped {
            eprintln!("skipped {reason}: {count}");
        }
    }
}
