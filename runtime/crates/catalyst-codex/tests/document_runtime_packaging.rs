#[cfg(windows)]
mod windows {
    use std::path::PathBuf;
    use std::process::Command;

    fn repository() -> PathBuf {
        let canonical = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .expect("repository root must exist");
        let display = canonical.to_string_lossy();
        PathBuf::from(display.strip_prefix(r"\\?\").unwrap_or(&display))
    }

    #[test]
    fn document_runtime_lock_and_dry_run_are_pinned() {
        let repository = repository();
        let lock: serde_json::Value = serde_json::from_slice(
            &std::fs::read(repository.join("packaging/windows/document-runtime.lock.json"))
                .expect("document runtime lock must exist"),
        )
        .expect("document runtime lock must be valid JSON");

        assert_eq!(lock["schema_version"], 1);
        assert_eq!(lock["platform"], "windows-x64");
        assert_eq!(lock["node"]["version"], "24.14.0");
        assert_eq!(
            lock["node"]["sha256"],
            "313fa40c0d7b18575821de8cb17483031fe07d95de5994f6f435f3b345f85c66"
        );
        assert!(lock.get("officecli").is_none());
        assert_eq!(lock["pandoc"]["version"], "3.10");
        assert_eq!(
            lock["pandoc"]["sha256"],
            "bb808d00fd58762299d64582a9b4c3e4b106cd929e62c5f19bcdcb496f1e54ae"
        );

        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(repository.join("scripts/windows/prepare-document-runtime.ps1"))
            .arg("-DryRun")
            .arg("-Destination")
            .arg("target/runtime-dry-run")
            .arg("-CacheDir")
            .arg("target/runtime-cache-dry-run")
            .output()
            .expect("PowerShell dry run must start");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8(output.stdout).expect("dry run output must be UTF-8");
        assert!(
            stdout.contains("RUNTIME_DESTINATION:") && stdout.contains("runtime-dry-run"),
            "dry run must resolve and report the destination:\n{stdout}"
        );
        let mut previous = 0;
        for step in ["DOWNLOAD", "VERIFY", "STAGE", "PREFLIGHT", "MANIFEST"] {
            let marker = format!("RUNTIME_STEP:{step}");
            let position = stdout
                .find(&marker)
                .unwrap_or_else(|| panic!("missing {marker}:\n{stdout}"));
            assert!(position >= previous, "steps are out of order:\n{stdout}");
            previous = position;
        }
    }

    #[test]
    fn node_staging_extracts_only_the_pinned_runtime_files() {
        let script = std::fs::read_to_string(
            repository().join("scripts/windows/prepare-document-runtime.ps1"),
        )
        .expect("runtime preparation script must exist");

        assert!(script.contains("[System.IO.Compression.ZipFile]::OpenRead"));
        assert!(script.contains(".GetEntry("));
        assert!(
            !script.contains("Expand-Archive"),
            "PowerShell 5.1 full archive extraction is path-length unsafe"
        );
    }

    #[test]
    fn windows_package_includes_an_exact_hashed_runtime_subtree() {
        let repository = repository();
        let script = std::fs::read_to_string(repository.join("scripts/windows/build-package.ps1"))
            .expect("Windows package script must exist");

        for relative in [
            "runtime/runtime-manifest.json",
            "runtime/node/node.exe",
            "runtime/node/LICENSE",
            "runtime/pandoc/pandoc.exe",
            "runtime/pandoc/COPYING.md",
            "runtime/pandoc/COPYRIGHT",
        ] {
            assert!(
                script.contains(relative),
                "package allowlist is missing {relative}"
            );
        }
        assert!(script.contains("prepare-document-runtime.ps1"));
        assert!(script.contains("Get-ChildItem -LiteralPath $DistDir -Recurse"));
        assert!(script.contains(".Replace('\\', '/')"));
        assert!(script.contains("[System.StringComparer]::Ordinal"));
        assert!(script.contains("[char[]]@('\\', '/')"));
        assert!(!script.contains("[char[]]@('\\\\', '/')"));
        assert!(script.contains("New-Item -ItemType Junction"));
        assert!(script.contains("rusty_v8 cross-drive junction"));

        let readme =
            std::fs::read_to_string(repository.join("packaging/windows/README-WINDOWS.txt"))
                .expect("Windows package README must exist");
        assert!(readme.contains("Unsafe checksum path"));
        assert!(readme.contains("Get-ChildItem -LiteralPath $root -Recurse"));
        assert!(readme.contains("runtime/pandoc/pandoc.exe"));

        let boundary =
            std::fs::read_to_string(repository.join("scripts/test-client-package-boundary.ps1"))
                .expect("client package boundary script must exist");
        assert!(boundary.contains("CatalystPackageScanner"));
        assert!(!boundary.contains("[System.IO.File]::ReadAllBytes"));
    }
}
