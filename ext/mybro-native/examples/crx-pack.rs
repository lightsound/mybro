//! Packs an unpacked extension directory into a CRX3 file signed with a
//! throwaway key, for the chrome-route evidence harness:
//!   cargo run --example crx-pack -- <extension-dir> <output.crx>

use std::fs;
use std::path::Path;
use std::process::exit;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 {
        eprintln!("usage: crx-pack <extension-dir> <output.crx>");
        exit(2);
    }
    let source = Path::new(&args[1]);
    if !source.join("manifest.json").is_file() {
        eprintln!("{}: no manifest.json", source.display());
        exit(1);
    }
    let zip = match mybro_native::zip_folder_for_harness(source) {
        Ok(zip) => zip,
        Err(error) => {
            eprintln!("zip failed: {error}");
            exit(1);
        }
    };
    let mut rng = rand::rng();
    let key = rsa::RsaPrivateKey::new(&mut rng, 2048).expect("keygen");
    let bytes = mybro_native::pack_crx(&zip, &key);
    if let Err(error) = fs::write(&args[2], &bytes) {
        eprintln!("write failed: {error}");
        exit(1);
    }
    println!("packed {} -> {} ({} bytes)", args[1], args[2], bytes.len());
}
