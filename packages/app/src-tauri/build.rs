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
        use std::{path::PathBuf, process::Command};
        for path in [
            "bundle.mjs",
            "installer-fixture.c",
            "../../server/app-only",
            "../../server/src",
            "../../plugin/src/sql",
            "../../server/package.json",
            "peer.m",
            "desktop.h",
            "editor.h",
            "archive.swift",
            "laya.swift",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        let node = Command::new("node").arg("bundle.mjs").output().unwrap();
        assert!(node.status.success());
        println!(
            "cargo:rustc-env=APP_NODE={}",
            String::from_utf8(node.stdout).unwrap().trim()
        );
        let target = std::env::var("TARGET").unwrap();
        let relay = format!("target/native/gatekeeper-relay-{target}");
        assert!(
            Command::new("xcrun")
                .args([
                    "swiftc",
                    "-parse-as-library",
                    "-O",
                    "-D",
                    "BUNDLED",
                    "../../server/app-only/relay.swift",
                    "-o",
                    &relay
                ])
                .status()
                .unwrap()
                .success()
        );
        let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let object = out.join("peer.o");
        let archive = out.join("archive.o");
        assert!(
            Command::new("xcrun")
                .args([
                    "swiftc",
                    "-parse-as-library",
                    "-O",
                    "-whole-module-optimization",
                    "-emit-object",
                    "archive.swift",
                    "laya.swift",
                    "-o"
                ])
                .arg(&archive)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("xcrun")
                .args([
                    "clang",
                    "-fobjc-arc",
                    if cfg!(feature = "proof") {
                        "-DPROOF"
                    } else {
                        "-UPROOF"
                    },
                    "-c",
                    "peer.m",
                    "-o"
                ])
                .arg(&object)
                .status()
                .unwrap()
                .success()
        );
        assert!(
            Command::new("ar")
                .arg("rcs")
                .arg(out.join("libpeer.a"))
                .arg(object)
                .arg(archive)
                .status()
                .unwrap()
                .success()
        );
        println!("cargo:rustc-link-search=native={}", out.display());
        let sdk = Command::new("xcrun")
            .arg("--show-sdk-path")
            .output()
            .unwrap();
        assert!(sdk.status.success());
        println!(
            "cargo:rustc-link-search=native={}/usr/lib/swift",
            String::from_utf8(sdk.stdout).unwrap().trim()
        );
        println!("cargo:rustc-link-lib=z");
        println!("cargo:rustc-link-lib=static=peer");
        println!("cargo:rustc-link-lib=framework=Security");
        println!("cargo:rustc-link-lib=framework=CoreML");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
        let manifest = tauri_build::AppManifest::new().commands(&["shell"]);
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
    }
}
