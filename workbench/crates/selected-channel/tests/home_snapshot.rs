use std::collections::HashSet;

use catalyst_selected_channel::followed_companies::FollowedCompaniesHomeExport;
use catalyst_selected_channel::home::{
    HomeContextExport, HomeSnapshotBuilder, SNAPSHOT_FILES, SNAPSHOT_PREFIX,
};
use catalyst_selected_channel::rss::{RssHomeArticle, RssHomeExport};
use catalyst_selected_channel::wechat::WechatHomeExport;

fn fixture_export(rss_title: &str) -> HomeContextExport {
    HomeContextExport {
        wechat: WechatHomeExport {
            categories: vec![],
            accounts: vec![],
            articles: vec![],
            downloaded_content: vec![],
        },
        followed_companies: FollowedCompaniesHomeExport {
            companies: vec![],
            details: vec![],
            events: vec![],
        },
        rss: RssHomeExport {
            sources: vec![],
            articles: vec![RssHomeArticle {
                article_id: "article".to_owned(),
                source_id: "source".to_owned(),
                source_name: "Source".to_owned(),
                category: "Technology".to_owned(),
                original_url: "https://news.example/article".to_owned(),
                title: rss_title.to_owned(),
                author: None,
                published_at_ms: Some(1_000),
                first_seen_at_ms: 2_000,
            }],
        },
    }
}

#[test]
fn snapshot_publication_is_flat_deterministic_and_content_addressed() {
    let root = tempfile::tempdir().unwrap();
    let builder = HomeSnapshotBuilder::open(root.path()).unwrap();

    let first = builder.publish(&fixture_export("First")).unwrap();
    let second = builder.publish(&fixture_export("First")).unwrap();
    let changed = builder.publish(&fixture_export("Changed")).unwrap();

    assert_eq!(first.digest, second.digest);
    assert_eq!(first.root, second.root);
    assert_ne!(first.digest, changed.digest);
    assert_ne!(first.root, changed.root);
    let expected_name = format!(
        "catalyst-selected-channel-context-read-first-{}",
        first.digest
    );
    assert_eq!(
        first.root.file_name().and_then(|name| name.to_str()),
        Some(expected_name.as_str())
    );
    assert_eq!(first.files.len(), SNAPSHOT_FILES.len());
    assert!(
        first
            .files
            .iter()
            .all(|path| path.parent() == Some(first.root.as_path()))
    );
    assert_eq!(
        std::fs::read_dir(&first.root).unwrap().count(),
        SNAPSHOT_FILES.len()
    );
    assert!(first.files.iter().all(|path| path.is_file()));
}

#[test]
fn snapshot_cleanup_only_removes_staging_and_unreferenced_valid_snapshots() {
    let root = tempfile::tempdir().unwrap();
    let snapshots = root.path().join("snapshots");
    let staging = snapshots.join(".staging");
    std::fs::create_dir_all(staging.join("abandoned")).unwrap();
    std::fs::write(staging.join("abandoned").join("partial"), b"partial").unwrap();
    let referenced_digest = "a".repeat(64);
    let unreferenced_digest = "b".repeat(64);
    let referenced = snapshots.join(format!("{SNAPSHOT_PREFIX}{referenced_digest}"));
    let unreferenced = snapshots.join(format!("{SNAPSHOT_PREFIX}{unreferenced_digest}"));
    let legacy_referenced = snapshots.join(format!(
        "catalyst-selected-channel-context-{referenced_digest}"
    ));
    let legacy_unreferenced = snapshots.join(format!(
        "catalyst-selected-channel-context-{unreferenced_digest}"
    ));
    let invalid_reserved = snapshots.join(format!("{SNAPSHOT_PREFIX}not-a-digest"));
    let unrelated = snapshots.join("user-directory");
    for directory in [
        &referenced,
        &unreferenced,
        &legacy_referenced,
        &legacy_unreferenced,
        &invalid_reserved,
        &unrelated,
    ] {
        std::fs::create_dir_all(directory).unwrap();
    }

    let builder = HomeSnapshotBuilder::open(root.path()).unwrap();
    assert_eq!(std::fs::read_dir(&staging).unwrap().count(), 0);
    assert!(referenced.is_dir());
    assert!(unreferenced.is_dir());
    assert!(legacy_referenced.is_dir());
    assert!(legacy_unreferenced.is_dir());
    assert!(invalid_reserved.is_dir());
    assert!(unrelated.is_dir());

    builder
        .collect_unreferenced(&HashSet::from([referenced_digest]))
        .unwrap();
    assert!(referenced.is_dir());
    assert!(!unreferenced.exists());
    assert!(legacy_referenced.is_dir());
    assert!(!legacy_unreferenced.exists());
    assert!(invalid_reserved.is_dir());
    assert!(unrelated.is_dir());
}
