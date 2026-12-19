#[cfg(target_os = "macos")]
fn main() -> std::io::Result<()> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../.scratch");
    if std::env::args().nth(1).as_deref() == Some("--download") && std::env::var_os("CI").is_none()
    {
        return gatekeeper_app::laya::Download::new().install(&root);
    }
    gatekeeper_app::laya::Installation::default().serve(
        &root,
        std::io::stdin().lock(),
        std::io::stdout().lock(),
    )
}
#[cfg(not(target_os = "macos"))]
fn main() {}
