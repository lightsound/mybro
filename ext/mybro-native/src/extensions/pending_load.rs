use std::{collections::HashMap, path::Path};

pub(super) fn validate_fixture_path(path: &str) -> Result<(), String> {
    if path.is_empty() {
        return Err("fixture path is empty".into());
    }
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err("fixture path must be absolute".into());
    }
    if !path.is_dir() {
        return Err("fixture path is not a directory".into());
    }
    if !path.join("manifest.json").is_file() {
        return Err("fixture has no manifest.json".into());
    }
    Ok(())
}

/// The generation discipline of the pending-load map, factored as pure logic
/// so cargo tests can pin it without WebKit: entries carry a monotonic
/// generation, and a stale actor — above all the uncancellable scheduled
/// finish of a superseded load — must never disturb a newer generation's
/// entry.
pub(super) trait LoadGeneration {
    fn load_generation(&self) -> u64;
}

/// Claims a pending-load entry for finishing: removes and returns it only
/// when it exists AND its generation matches exactly. Every other outcome —
/// missing entry, newer generation in place — errors without touching the
/// map, so a stale finish cannot destroy the load that superseded it.
pub(super) fn claim_pending_entry<V: LoadGeneration>(
    pending: &mut HashMap<String, V>,
    id: &str,
    generation: u64,
) -> Result<V, String> {
    let Some(current) = pending.get(id) else {
        return Err("the extension load was superseded".to_owned());
    };
    if current.load_generation() != generation {
        return Err("the extension load was superseded".to_owned());
    }
    pending
        .remove(id)
        .ok_or_else(|| "the extension load was superseded".to_owned())
}

/// Invalidates a pending entry only while its generation still matches —
/// used to reap zombie entries after a failed load without ever touching a
/// newer legitimate entry for the same id. Returns whether anything was
/// removed.
pub(super) fn invalidate_pending_entry<V: LoadGeneration>(
    pending: &mut HashMap<String, V>,
    id: &str,
    generation: u64,
) -> bool {
    let current = pending
        .get(id)
        .is_some_and(|entry| entry.load_generation() == generation);
    if !current {
        return false;
    }
    pending.remove(id);
    true
}

#[cfg(test)]
mod tests {
    use super::{
        LoadGeneration, claim_pending_entry, invalidate_pending_entry, validate_fixture_path,
    };
    use std::collections::HashMap;

    #[test]
    fn fixture_path_rejects_empty_relative_and_missing_paths() {
        assert!(validate_fixture_path("").is_err());
        assert!(validate_fixture_path("relative/fixture").is_err());
        assert!(validate_fixture_path("/definitely/missing/mybro-extension-fixture").is_err());
    }

    #[derive(Debug)]
    struct StubPending {
        generation: u64,
        payload: u32,
    }

    impl LoadGeneration for StubPending {
        fn load_generation(&self) -> u64 {
            self.generation
        }
    }

    fn pending_with(generation: u64) -> HashMap<String, StubPending> {
        let mut map = HashMap::new();
        map.insert(
            "x".to_owned(),
            StubPending {
                generation,
                payload: u32::try_from(generation).unwrap(),
            },
        );
        map
    }

    // The defect-1 regression: a stale finish — the uncancellable scheduled
    // completion of a superseded load — must error without touching the newer
    // generation's entry. Before the fix the entry was removed first and the
    // newer load's reply was never sent.
    #[test]
    fn a_stale_claim_never_removes_a_newer_generation() {
        let mut map = pending_with(2);
        let result = claim_pending_entry(&mut map, "x", 1);
        assert_eq!(result.unwrap_err(), "the extension load was superseded");
        assert_eq!(map.len(), 1, "the newer entry must survive the stale claim");
        assert_eq!(map["x"].generation, 2);
    }

    #[test]
    fn a_matching_claim_removes_and_hands_over_the_entry() {
        let mut map = pending_with(2);
        let claimed = claim_pending_entry(&mut map, "x", 2).expect("the generation matches");
        assert_eq!(claimed.payload, 2);
        assert!(map.is_empty(), "a claimed entry is consumed");
    }

    #[test]
    fn a_claim_for_a_missing_entry_errors_without_side_effects() {
        let mut map: HashMap<String, StubPending> = HashMap::new();
        let result = claim_pending_entry(&mut map, "x", 1);
        assert_eq!(result.unwrap_err(), "the extension load was superseded");
        assert!(map.is_empty());
        // and a claim against a different id leaves other entries alone
        let mut map = pending_with(2);
        claim_pending_entry(&mut map, "other", 2).unwrap_err();
        assert_eq!(map.len(), 1);
    }

    // The defect-2 regression: the zombie reap must remove exactly the failed
    // load's own generation and nothing else.
    #[test]
    fn invalidation_removes_only_the_matching_generation() {
        let mut map = pending_with(3);
        assert!(invalidate_pending_entry(&mut map, "x", 3));
        assert!(map.is_empty());

        let mut map = pending_with(4);
        assert!(
            !invalidate_pending_entry(&mut map, "x", 3),
            "a newer legitimate entry must survive the reap of the failed load"
        );
        assert_eq!(map.len(), 1);
        assert_eq!(map["x"].generation, 4);
    }

    #[test]
    fn invalidation_of_a_missing_entry_is_a_noop() {
        let mut map: HashMap<String, StubPending> = HashMap::new();
        assert!(!invalidate_pending_entry(&mut map, "x", 9));
        assert!(map.is_empty());
    }
}
