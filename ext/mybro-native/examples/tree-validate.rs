//! Validates an unpacked extension tree through the production chrome-route
//! rules and prints the exact refusal or the classified policy, for M9
//! fixture iteration: `cargo run --example tree-validate -- <extension-dir>`

use std::path::Path;
use std::process::exit;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 2 {
        eprintln!("usage: tree-validate <extension-dir>");
        exit(2);
    }
    match mybro_native::validate_tree_chrome_for_harness(Path::new(&args[1])) {
        Ok(policy) => println!("VALIDATE OK: {policy:?}"),
        Err(error) => {
            println!("VALIDATE REFUSED: {error}");
            exit(1);
        }
    }
}
