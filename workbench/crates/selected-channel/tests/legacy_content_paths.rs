//! The v7 migration rewrote no `html_path` and moved no file, so a database that has been through
//! it still points migrated articles at `content/wechat/<article-id>/article.html` while anything
//! downloaded since lands in `content/<article-id>/`. Reading rebuilt the second shape from the
//! article id and ignored the stored path entirely, so a single migrated article failed to read —
//! and because the home export reads every downloaded article, that one failure surfaced as the
//! whole Selected Channel failing to load.
//!
//! The migration suite next door proves the old file still exists. These prove it is still
//! reachable, which is the part that broke.

use std::fs;
use std::path::Path;

mod support;

use catalyst_selected_channel::wechat::{UNCATEGORIZED_ID, WechatServerClient};
use rusqlite::{Connection, params};
use support::account_scoped::{SelectedChannelStore, WechatService};
use tempfile::tempdir;

const DATABASE: &str = "wechat-v1.sqlite3";
const LEGACY_ID: &str = "wechat-article_legacy";
const CURRENT_ID: &str = "wechat-article_current";
const SERVER: &str = "https://selected-channel.example";

#[test]
fn reads_a_migrated_article_through_its_stored_legacy_path() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = prepare(&root);

    let content = service.read_content(LEGACY_ID).unwrap();

    assert!(content.html.contains("迁移正文"));
}

#[test]
fn reads_an_article_stored_under_the_current_layout() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = prepare(&root);

    let content = service.read_content(CURRENT_ID).unwrap();

    assert!(content.html.contains("新正文"));
}

#[test]
fn home_export_carries_both_layouts() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = prepare(&root);

    // The export is all-or-nothing: one unreadable article used to take the entire home context
    // down as `selected_channel_home_context_unavailable`.
    let export = service.export_for_home().unwrap();

    let mut ids: Vec<&str> = export
        .downloaded_content
        .iter()
        .map(|content| content.article_id.as_str())
        .collect();
    ids.sort_unstable();
    assert_eq!(ids, [CURRENT_ID, LEGACY_ID]);
}

#[test]
fn refuses_a_stored_path_that_climbs_out_of_the_content_root() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = prepare(&root);
    fs::write(root.join("outside.html"), "<html>越界</html>").unwrap();
    repoint(&root, LEGACY_ID, "content/../outside.html");

    assert!(service.read_content(LEGACY_ID).is_err());
}

#[test]
fn refuses_an_absolute_stored_path() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = prepare(&root);
    let outside = directory.path().join("outside.html");
    fs::write(&outside, "<html>越界</html>").unwrap();
    repoint(&root, LEGACY_ID, outside.to_str().unwrap());

    assert!(service.read_content(LEGACY_ID).is_err());
}

// Only where a symlink can be created without elevation: on Windows that is a developer-mode or
// administrator privilege, and a test that silently skips is better than one that fails on a
// machine without it.
#[cfg(unix)]
#[test]
fn refuses_a_symlink_that_leaves_the_content_root() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service = prepare(&root);
    let outside = directory.path().join("outside.html");
    fs::write(&outside, "<html>越界</html>").unwrap();
    let link = root.join("content").join("escape.html");
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    repoint(&root, LEGACY_ID, "content/escape.html");

    // Comparing the unresolved paths would accept this: the link itself sits inside the content
    // root and only its target does not.
    assert!(service.read_content(LEGACY_ID).is_err());
}

fn prepare(root: &Path) -> WechatService {
    fs::create_dir_all(root).unwrap();
    SelectedChannelStore::open(root).unwrap();

    write_article(
        root,
        LEGACY_ID,
        &format!("content/wechat/{LEGACY_ID}/article.html"),
        "<html>迁移正文</html>",
    );
    write_article(
        root,
        CURRENT_ID,
        &format!("content/{CURRENT_ID}/article.html"),
        "<html>新正文</html>",
    );

    WechatService::open(root, WechatServerClient::new(SERVER).unwrap()).unwrap()
}

fn write_article(root: &Path, article_id: &str, relative: &str, html: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, html).unwrap();

    let connection = Connection::open(root.join(DATABASE)).unwrap();
    connection
        .execute(
            "INSERT OR IGNORE INTO wechat_accounts (
               account_id,fakeid,nickname,alias,avatar_url,local_category_id,
               category_assignment,subscribed,server_present,user_managed,created_at_ms,updated_at_ms
             ) VALUES ('account-legacy','fake-legacy','公众号','','',?1,'user',1,0,1,1,1)",
            params![UNCATEGORIZED_ID],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO wechat_articles (
               article_id,account_id,original_url,discovered_at_ms,parse_status,
               download_state,html_path,created_at_ms,updated_at_ms
             ) VALUES (?1,'account-legacy',?2,10,'ready','downloaded',?3,10,10)",
            params![
                article_id,
                format!("https://mp.weixin.qq.com/s/{article_id}"),
                relative
            ],
        )
        .unwrap();
}

fn repoint(root: &Path, article_id: &str, relative: &str) {
    Connection::open(root.join(DATABASE))
        .unwrap()
        .execute(
            "UPDATE wechat_articles SET html_path = ?2 WHERE article_id = ?1",
            params![article_id, relative],
        )
        .unwrap();
}
