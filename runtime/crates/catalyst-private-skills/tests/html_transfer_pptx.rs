use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use catalyst_package_catalog::PackageExposure;
use catalyst_private_skills::BundleReader;
use catalyst_private_skills::MaterializeRequest;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PackageCatalogFile;
use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::PrivateSkillManifest;
use catalyst_private_skills::PrivateSkillMaterializer;
use catalyst_private_skills::PrivateSkillProvider;
use catalyst_private_skills::PublishedSkillKey;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::SkillKeyAccess;
use catalyst_private_skills::SkillKeyFuture;
use catalyst_private_skills::pack_skills;

const SKILL_ID: &str = "html-transfer-pptx";
const CAPABILITY: &str = "skill.html-transfer-pptx";
const VERSION: &str = "2.1.1";
const SCRIPT: &str = "scripts/dom-to-pptx.cjs";
const RUNTIME_FILES: [&str; 3] = ["agents/openai.yaml", "LICENSE", SCRIPT];

fn skill_root() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../skills")
        .join(SKILL_ID)
}

#[test]
fn html_transfer_pptx_is_a_user_visible_private_skill() {
    let manifest = PrivateSkillManifest::load(&skill_root()).unwrap();
    assert_eq!(manifest.skill_id, SKILL_ID);
    assert_eq!(manifest.version, VERSION);
    assert_eq!(manifest.required_capability, CAPABILITY);
    assert!(manifest.dependencies.is_empty());
    assert_eq!(manifest.runtime.files, RUNTIME_FILES);

    let catalog = PackageCatalogFile::parse(include_str!("../../../skills/catalog.toml")).unwrap();
    let package = catalog.get(SKILL_ID).unwrap();
    assert_eq!(package.exposure, PackageExposure::User);
}

#[tokio::test]
async fn encrypted_runtime_materializes_a_runnable_converter() {
    let package_source = tempfile::tempdir().unwrap();
    copy_tree(&skill_root(), &package_source.path().join(SKILL_ID));

    let packed = pack_skills(PackRequest {
        source: package_source.path().to_path_buf(),
    })
    .unwrap();
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        Arc::new(FakeKeyAccess {
            keys: packed.encrypted.keys,
        }),
    ));
    provider
        .initialize_entitlements(BTreeSet::from([CAPABILITY.to_string()]))
        .unwrap();

    let temp = tempfile::tempdir().unwrap();
    let materializer = PrivateSkillMaterializer::new(provider, temp.path().to_path_buf()).unwrap();
    let materialized = materializer
        .materialize(MaterializeRequest {
            package: format!("private/{SKILL_ID}/{VERSION}"),
        })
        .await
        .unwrap();

    let materialized_package = &materialized.root;
    let actual_files = walkdir::WalkDir::new(&materialized_package)
        .into_iter()
        .map(Result::unwrap)
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| {
            entry
                .path()
                .strip_prefix(&materialized_package)
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/")
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(
        actual_files,
        RUNTIME_FILES.into_iter().map(str::to_string).collect()
    );
    assert_eq!(
        fs::read(materialized.root.join(SCRIPT)).unwrap(),
        fs::read(skill_root().join(SCRIPT)).unwrap()
    );

    let output = Command::new("node")
        .arg(materialized.root.join(SCRIPT))
        .arg("--help")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "converter help failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("Usage:"));
    assert!(stdout.contains("--output <path>"));
    assert!(stdout.contains("--selector <css>"));
    assert!(stdout.contains("--prepare-script <path>"));
}

#[tokio::test]
async fn encrypted_runtime_runs_prepare_script_and_its_cleanup_for_each_slide() {
    let package_source = tempfile::tempdir().unwrap();
    copy_tree(&skill_root(), &package_source.path().join(SKILL_ID));

    let packed = pack_skills(PackRequest {
        source: package_source.path().to_path_buf(),
    })
    .unwrap();
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        Arc::new(FakeKeyAccess {
            keys: packed.encrypted.keys,
        }),
    ));
    provider
        .initialize_entitlements(BTreeSet::from([CAPABILITY.to_string()]))
        .unwrap();

    let temp = tempfile::tempdir().unwrap();
    let materializer = PrivateSkillMaterializer::new(provider, temp.path().to_path_buf()).unwrap();
    let materialized = materializer
        .materialize(MaterializeRequest {
            package: format!("private/{SKILL_ID}/{VERSION}"),
        })
        .await
        .unwrap();

    let input = temp.path().join("slides.html");
    fs::write(
        &input,
        r#"<!doctype html>
<html><body>
  <section class="slide" style="width:960px;height:540px">First slide</section>
  <section class="slide" style="width:960px;height:540px">Second slide</section>
</body></html>"#,
    )
    .unwrap();

    let (event_receiver, event_log) = prepare_script_event_receiver(4);
    let prepare_script = temp.path().join("prepare.js");
    fs::write(
        &prepare_script,
        format!(
            r#"window.domToPptxPrepareSlide = async ({{ slide, index }}) => {{
  slide.setAttribute('data-prepare-marker', String(index));
  await fetch('{event_receiver}/prepare/' + index);
  return async () => {{
    slide.removeAttribute('data-prepare-marker');
    await fetch('{event_receiver}/cleanup/' + index);
  }};
}};"#,
        ),
    )
    .unwrap();

    let output_path = temp.path().join("prepared.pptx");
    let output = Command::new("node")
        .arg(materialized.root.join(SCRIPT))
        .arg(&input)
        .arg("--selector")
        .arg(".slide")
        .arg("--prepare-script")
        .arg(&prepare_script)
        .arg("--output")
        .arg(&output_path)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "converter failed:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output_path.is_file());
    assert_eq!(
        event_log.join().unwrap(),
        ["/prepare/0", "/cleanup/0", "/prepare/1", "/cleanup/1"]
    );
}

struct FakeKeyAccess {
    keys: Vec<PublishedSkillKey>,
}

impl SkillKeyAccess for FakeKeyAccess {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        Box::pin(async move {
            self.keys
                .iter()
                .find(|key| key.identity == release)
                .ok_or(PrivateSkillError::ReleaseKey("fixture release not found"))?
                .data_key()
        })
    }
}

fn copy_tree(source: &Path, destination: &Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn prepare_script_event_receiver(
    expected_events: usize,
) -> (String, thread::JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let event_log = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut events = Vec::with_capacity(expected_events);
        while events.len() < expected_events {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut request = Vec::new();
                    let mut buffer = [0; 1024];
                    while !request.windows(4).any(|bytes| bytes == b"\r\n\r\n") {
                        let read = stream.read(&mut buffer).unwrap();
                        assert_ne!(read, 0, "event request closed before headers arrived");
                        request.extend_from_slice(&buffer[..read]);
                    }
                    let request = String::from_utf8(request).unwrap();
                    let target = request
                        .split_whitespace()
                        .nth(1)
                        .expect("event request has a target")
                        .to_string();
                    stream
                        .write_all(
                            b"HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .unwrap();
                    events.push(target);
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        Instant::now() < deadline,
                        "timed out waiting for {expected_events} prepare-script events; received {events:?}"
                    );
                    thread::sleep(Duration::from_millis(10));
                }
                Err(error) => panic!("failed to accept prepare-script event: {error}"),
            }
        }
        events
    });
    (format!("http://{address}"), event_log)
}
