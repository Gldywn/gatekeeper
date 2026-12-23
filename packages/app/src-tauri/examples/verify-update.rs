// Verify the release offline with the same plugin and configuration as an installed app.
#[cfg(target_os = "macos")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::Value;
    use std::{fs, path::PathBuf};
    use tauri::test::{mock_builder, mock_context, noop_assets};
    use tauri_plugin_updater::UpdaterExt;

    let run = PathBuf::from(std::env::args_os().nth(1).ok_or("Missing release folder")?);
    let config: Value =
        serde_json::from_slice(&fs::read("packages/app/src-tauri/tauri.conf.json")?)?;
    let package: Value = serde_json::from_slice(&fs::read("package.json")?)?;
    let version = package["version"].as_str().ok_or("Missing version")?;
    let mut context = mock_context(noop_assets());
    context
        .config_mut()
        .plugins
        .0
        .insert("updater".into(), config["plugins"]["updater"].clone());
    context.package_info_mut().version = "0.0.0".parse()?;
    let app = mock_builder()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(context)?;
    let manifest: Value = serde_json::from_slice(&fs::read(run.join("latest.json"))?)?;
    let url = format!(
        "https://github.com/Gldywn/gatekeeper/releases/download/v{version}/Gatekeeper.app.tar.gz"
    );
    if manifest["version"] != version
        || manifest["platforms"]
            .as_object()
            .is_none_or(|p| p.len() != 1)
        || manifest["platforms"]["darwin-aarch64"]["url"] != url
    {
        return Err("Unexpected update manifest".into());
    }
    let update = app
        .updater()?
        .restore_update(manifest)?
        .ok_or("No update")?;
    if update.version != version || update.download_url.as_str() != url {
        return Err("Unexpected update version or URL".into());
    }
    let bytes = fs::read(run.join("Gatekeeper.app.tar.gz"))?;
    update.verify(&bytes)?;

    // Both the app and the plugin strip one component. Require the same root and inspect
    // raw headers so metadata records cannot hide behind an ordinary file.
    let out = run.join("unpacked");
    fs::create_dir(&out)?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
    for entry in archive.entries()?.raw(true) {
        let mut entry = entry?;
        let header = entry.header();
        let path = entry.path()?;
        if !path.starts_with("Gatekeeper.app")
            || path
                .iter()
                .any(|part| part.as_encoded_bytes().starts_with(b"._"))
            || !matches!(
                header.entry_type(),
                tar::EntryType::Regular | tar::EntryType::Directory
            )
            || header.uid()? != 0
            || header.gid()? != 0
            || header.username()? != Some("")
            || header.groupname()? != Some("")
            || !entry.unpack_in(&out)?
        {
            return Err("Unexpected update archive entry".into());
        }
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn main() {
    panic!("Verifying the Mac update requires macOS");
}
