//! Puts the official content packs into the program, because a phone has no other place for them.

use std::fmt::Write;
use std::path::Path;
use std::{env, fs};

fn main() {
    let root = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../packs");
    let root = fs::canonicalize(root).unwrap();
    println!("cargo:rerun-if-changed={}", root.display());

    let mut directories: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.join("pack.json").is_file())
        .collect();
    directories.sort();

    let mut code = String::from("static OFFICIAL: &[(&str, &[u8])] = &[\n");
    for directory in directories {
        let (pack, book) = (directory.join("pack.json"), directory.join("book.epub"));
        for file in [&pack, &book] {
            println!("cargo:rerun-if-changed={}", file.display());
        }
        writeln!(code, "    (include_str!({pack:?}), include_bytes!({book:?})),").unwrap();
    }
    code.push_str("];\n");
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("packs.rs"), code).unwrap();
}
