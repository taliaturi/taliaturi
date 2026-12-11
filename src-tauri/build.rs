use std::{env, fs, path::PathBuf};

const WINDOWS_MANIFEST: &str = r#"<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
</assembly>
"#;

fn main() {
    let integration_tests = env::var_os("CARGO_FEATURE_INTEGRATION_TESTS").is_some();
    let windows_msvc = env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");

    if !(integration_tests && windows_msvc) {
        tauri_build::build();
        return;
    }

    // The integration tests run the commands under Tauri's test runtime. On Windows their executable
    // only loads with the application manifest, which tauri-build embeds in the application alone.
    // For this build it is embedded in every target instead; the manifest is the one tauri-build uses.
    let manifest = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("windows-app-manifest.xml");
    fs::write(&manifest, WINDOWS_MANIFEST).expect("failed to write the Windows manifest");

    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());

    let attributes = tauri_build::Attributes::new()
        .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());

    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
