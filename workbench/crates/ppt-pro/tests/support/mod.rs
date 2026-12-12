// Boundary: test-only PPT Pro fixtures.

#![allow(dead_code)]

use std::{fs, io::Read, path::Path};

use sha2::{Digest, Sha256};

const VALID_PPTX: &[u8] = include_bytes!("../../assets/builtin-white-light-v1.pptx");

pub fn write_valid_pptx(path: &Path) {
    fs::write(path, VALID_PPTX).expect("write PPTX fixture");
}

pub fn valid_pptx_bytes() -> &'static [u8] {
    VALID_PPTX
}

pub fn valid_pptx_sha256() -> String {
    format!("{:x}", Sha256::digest(VALID_PPTX))
}

pub fn write_valid_frame_pack(root: &Path, source: &Path) {
    fs::create_dir_all(root.join("frames")).unwrap();
    fs::create_dir_all(root.join("native")).unwrap();
    fs::create_dir_all(root.join("profile")).unwrap();
    for role in ["cover", "body"] {
        let body_geometry = if role == "body" {
            " data-catalyst-content-safe-area=\"10,110,1200,560\" data-catalyst-header-bottom=\"100\""
        } else {
            ""
        };
        fs::write(
            root.join("frames").join(format!("{role}.svg")),
            format!(
                "<svg xmlns=\"http://www.w3.org/2000/svg\" data-catalyst-frame-clean=\"true\" data-catalyst-frame-role=\"{role}\" data-catalyst-title-safe-area=\"10,10,500,80\"{body_geometry} data-pptx-master=\"master_01\" data-pptx-layout=\"layout_{role}\"><rect data-pptx-layer=\"layout\" width=\"1280\" height=\"20\"/></svg>"
            ),
        )
        .unwrap();
    }
    fs::write(root.join("native/native_structure.json"), b"{}").unwrap();
    fs::write(root.join("profile/brand_profile.json"), b"{}").unwrap();
    let relative_files = [
        "frames/body.svg",
        "frames/cover.svg",
        "native/native_structure.json",
        "profile/brand_profile.json",
    ];
    let files = relative_files
        .iter()
        .map(|relative| {
            let bytes = fs::read(root.join(relative)).unwrap();
            serde_json::json!({
                "path": relative,
                "sha256": format!("{:x}", Sha256::digest(&bytes)),
                "size_bytes": bytes.len(),
            })
        })
        .collect::<Vec<_>>();
    let source_bytes = fs::read(source).unwrap();
    let frame = |role: &str, slide: u64| {
        serde_json::json!({
            "source_slide": slide,
            "master_key": "master_01",
            "layout_key": format!("layout_{role}"),
            "prototype": format!("frames/{role}.svg"),
            "title_safe_area": {"x": 10, "y": 10, "width": 500, "height": 80},
            "content_safe_area": if role == "body" {
                serde_json::json!({"x": 10, "y": 110, "width": 1200, "height": 560})
            } else {
                serde_json::Value::Null
            },
            "header_bottom": if role == "body" {
                serde_json::json!(100)
            } else {
                serde_json::Value::Null
            },
            "protected_asset_sha256": [],
        })
    };
    let manifest = serde_json::json!({
        "schema": "catalyst.ppt-template-frame-pack.v1",
        "compiler_version": catalyst_ppt_pro::FRAME_PACK_COMPILER_VERSION,
        "source_pptx": {
            "sha256": format!("{:x}", Sha256::digest(&source_bytes)),
            "size_bytes": source_bytes.len(),
        },
        "slide_size": {"width_px": 1280, "height_px": 720},
        "roles": {
            "cover": frame("cover", 1),
            "body": frame("body", 2),
            "toc": null,
            "section": null,
            "ending": null,
        },
        "native_structure": "native/native_structure.json",
        "brand_profile": "profile/brand_profile.json",
        "files": files,
        "timings_ms": {"inventory": 1, "role_selection": 1, "compile": 1},
    });
    fs::write(
        root.join("frame-pack.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
}

pub fn rewrite_frame_pack_file(root: &Path, relative: &str, bytes: &[u8]) {
    fs::write(root.join(relative), bytes).unwrap();
    let manifest_path = root.join("frame-pack.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    let entry = manifest["files"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|entry| entry["path"] == relative)
        .unwrap();
    entry["sha256"] = serde_json::Value::String(format!("{:x}", Sha256::digest(bytes)));
    entry["size_bytes"] = serde_json::json!(bytes.len());
    fs::write(manifest_path, serde_json::to_vec_pretty(&manifest).unwrap()).unwrap();
}

pub fn read_pptx_member(path: &Path, member: &str) -> Vec<u8> {
    let file = fs::File::open(path).expect("open PPTX fixture");
    let mut archive = zip::ZipArchive::new(file).expect("read PPTX fixture");
    let mut entry = archive.by_name(member).expect("find PPTX member");
    let mut bytes = Vec::new();
    entry.read_to_end(&mut bytes).expect("read PPTX member");
    bytes
}
