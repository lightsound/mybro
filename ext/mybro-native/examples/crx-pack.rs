//! Packs an unpacked extension directory into a CRX3 file signed with a
//! throwaway key, for the chrome-route evidence harness:
//!   cargo run --example crx-pack -- <extension-dir> <output.crx>

use std::fs;
use std::io::Write as _;
use std::path::Path;
use std::process::exit;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 && args.len() != 4 {
        let _ = writeln!(
            std::io::stderr(),
            "usage: crx-pack <extension-dir> <output.crx> [max-written-mb]"
        );
        exit(2);
    }
    let source = Path::new(&args[1]);
    if !source.join("manifest.json").is_file() {
        let _ = writeln!(std::io::stderr(), "{}: no manifest.json", source.display());
        exit(1);
    }
    let zip = match args.get(3) {
        // The chrome route's own extraction cap is 256 MB; the argument
        // exists for real-world packages like Bitwarden that exceed the
        // scoped route's 64 MB while staying well inside it.
        Some(mb) => {
            let Ok(mb) = mb.parse::<u64>() else {
                let _ = writeln!(std::io::stderr(), "max-written-mb must be a number");
                exit(2);
            };
            mybro_native::zip_folder_capped_for_harness(source, mb << 20)
        }
        None => mybro_native::zip_folder_for_harness(source),
    };
    let zip = match zip {
        Ok(zip) => zip,
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "zip failed: {error}");
            exit(1);
        }
    };
    let mut rng = rand::rng();
    let key = match rsa::RsaPrivateKey::new(&mut rng, 2048) {
        Ok(key) => key,
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "keygen failed: {error}");
            exit(1);
        }
    };
    let bytes = match mybro_native::pack_crx(&zip, &key) {
        Ok(bytes) => bytes,
        Err(error) => {
            let _ = writeln!(std::io::stderr(), "pack failed: {error}");
            exit(1);
        }
    };
    if let Err(error) = fs::write(&args[2], &bytes) {
        let _ = writeln!(std::io::stderr(), "write failed: {error}");
        exit(1);
    }
    let _ = writeln!(
        std::io::stdout(),
        "packed {} -> {} ({} bytes)",
        args[1],
        args[2],
        bytes.len()
    );
}
