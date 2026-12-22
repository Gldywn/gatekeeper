fn main() {
    use std::{path::PathBuf, process::Command};

    println!("cargo:rerun-if-env-changed=GATEKEEPER_BUILD_NODE");
    println!("cargo:rerun-if-changed=service-node-version");
    let node = std::env::var_os("GATEKEEPER_BUILD_NODE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let version = include_str!("service-node-version").trim();
            let dir = Command::new("mise")
                .args(["where", &format!("node@{version}")])
                .output()
                .expect("Set GATEKEEPER_BUILD_NODE to the service Node executable");
            assert!(dir.status.success(), "Node {version} required");
            PathBuf::from(String::from_utf8(dir.stdout).unwrap().trim()).join("bin/node")
        });
    assert!(node.is_absolute(), "GATEKEEPER_BUILD_NODE must be absolute");
    println!("cargo:rerun-if-changed={}", node.display());
    #[cfg(target_os = "macos")]
    assert!(
        Command::new("/usr/bin/codesign")
            .args([
                "--verify",
                "-R=identifier node and anchor apple generic \
                 and certificate 1[field.1.2.840.113635.100.6.2.6] \
                 and certificate leaf[field.1.2.840.113635.100.6.1.13] \
                 and certificate leaf[subject.OU] = HX7739G8FX",
            ])
            .arg(&node)
            .status()
            .unwrap()
            .success(),
        "Expected the official signed Node distribution"
    );
    println!("cargo:rerun-if-changed=roots.mjs");
    let roots = Command::new(&node)
        .env_clear()
        .arg("roots.mjs")
        .stderr(std::process::Stdio::inherit())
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
        for path in [
            "bundle.mjs",
            "sqlite.cjs",
            "pg-module.mjs",
            "proof-service.mjs",
            "../../../pnpm-lock.yaml",
            "kev-fixture.c",
            "../kev/confine.h",
            "../../service/src",
            "../../service/evals",
            "../../ui/src",
            "../../sql/src",
            "../../shared/src",
            "peer.m",
            "desktop.h",
            "editor.h",
            "archive.swift",
            "download.swift",
            "usage.swift",
        ] {
            println!("cargo:rerun-if-changed={path}");
        }
        let target = std::env::var("TARGET").unwrap();
        assert_eq!(target, "aarch64-apple-darwin");
        assert!(
            Command::new(node)
                .arg("bundle.mjs")
                .status()
                .unwrap()
                .success()
        );
        // Swift otherwise targets the SDK version even when Tauri targets older macOS.
        let deployment = "arm64-apple-macos13.5";
        let relay = format!("target/native/gatekeeper-relay-{target}");
        assert!(
            Command::new("xcrun")
                .args([
                    "swiftc",
                    "-target",
                    deployment,
                    "-parse-as-library",
                    "-O",
                    "-D",
                    "BUNDLED",
                    "../../service/src/relay.swift",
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
                    "-target",
                    deployment,
                    "-parse-as-library",
                    "-O",
                    "-whole-module-optimization",
                    "-emit-object",
                    "archive.swift",
                    "download.swift",
                    "usage.swift",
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
                    "-target",
                    deployment,
                    "-fobjc-arc",
                    if cfg!(feature = "proof") {
                        "-DPROOF"
                    } else {
                        "-UPROOF"
                    },
                    if std::env::var("PROFILE").unwrap() == "debug" {
                        "-DADHOC_HELPER"
                    } else {
                        "-UADHOC_HELPER"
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
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=UniformTypeIdentifiers");
        let manifest = tauri_build::AppManifest::new().commands(&["shell"]);
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).unwrap();
    }
}
