use super::*;

#[test]
fn only_an_installed_package_updates_itself() {
    let mac = Path::new("/Applications/Paige.app/Contents/MacOS/paige");
    let bin = Path::new("/usr/bin/paige");
    assert!(can_update(Some(BundleType::App), mac));
    assert!(can_update(Some(BundleType::Deb), bin));
    assert!(can_update(Some(BundleType::Rpm), bin));
    assert!(can_update(
        Some(BundleType::AppImage),
        Path::new("/tmp/.mount_Paige/usr/bin/paige")
    ));
    assert!(can_update(Some(BundleType::Nsis), Path::new("paige.exe")));
    // `cargo build` on macOS, Nix, and a program that is not in a package.
    assert!(!can_update(
        Some(BundleType::App),
        Path::new("/src/target/release/paige")
    ));
    assert!(!can_update(
        Some(BundleType::Deb),
        Path::new("/nix/store/hash-paige/bin/paige")
    ));
    assert!(!can_update(None, bin));
}

#[test]
fn only_a_replaceable_app_updates_without_a_question() {
    let directory = tempfile::tempdir().unwrap();
    let exe = directory.path().join("Paige.app/Contents/MacOS/paige");
    assert!(!is_silent(Some(BundleType::App), &exe));
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    assert!(is_silent(Some(BundleType::App), &exe));
    assert!(is_silent(Some(BundleType::AppImage), &exe));
    for bundle in [BundleType::Deb, BundleType::Rpm, BundleType::Nsis] {
        assert!(!is_silent(Some(bundle), &exe));
    }
}

#[test]
fn one_version_downloads_and_installs_one_time() {
    let updates = Updates::default();
    assert_eq!(updates.value(), json!({ "status": "none", "version": null }));
    assert!(!updates.begin());
    assert!(updates.wants("0.2.0"));

    updates.ready("0.2.0".into(), None);
    assert_eq!(updates.value(), json!({ "status": "ready", "version": "0.2.0" }));
    assert!(!updates.wants("0.2.0"));
    assert!(updates.wants("0.3.0"));

    assert!(updates.begin());
    assert!(!updates.begin());
    // A download that ends during the installation changes nothing.
    assert!(!updates.wants("0.3.0"));
    updates.ready("0.3.0".into(), None);
    assert_eq!(updates.value(), json!({ "status": "installing", "version": "0.2.0" }));

    updates.state().status = Status::Failed;
    assert!(updates.begin());
}

#[cfg(target_os = "linux")]
#[test]
fn a_cancelled_question_is_not_a_failure() {
    use std::process::Command;
    let run = |code: &str| linux::run(Command::new("/bin/sh").args(["-c", code]));
    assert!(run("exit 0").unwrap());
    assert!(!run("exit 126").unwrap());
    assert!(run("exit 1").is_err());
    assert!(run("exit 127").is_err());
}
