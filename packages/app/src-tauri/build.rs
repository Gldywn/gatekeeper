fn main() {
    println!("cargo:rerun-if-changed=roots.mjs");
    let roots = std::process::Command::new("node")
        .arg("roots.mjs")
        .output()
        .expect("Node is required");
    assert!(roots.status.success() && roots.stdout.starts_with(b"-----BEGIN CERTIFICATE-----"));
    std::fs::write(
        std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("roots.pem"),
        roots.stdout,
    )
    .unwrap();
    #[cfg(target_os = "macos")]
    {
        let manifest = tauri_build::AppManifest::new().commands(&["shell"]);
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
    }
}
