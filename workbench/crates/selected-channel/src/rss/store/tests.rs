use tempfile::tempdir;

use super::{DATABASE_FILE, POLL_LEASE, RssStore, decode_failure_snapshot};
use crate::MAX_PUBLIC_TIMESTAMP_MS;
use crate::rss::{
    RssArticleQuery, RssFeedCommit, RssFeedItem, RssHttpValidators, RssSourceGroup,
    RssSourceMetadata,
};

#[cfg(windows)]
#[test]
fn opens_database_when_its_wal_path_exceeds_max_path() {
    let directory = tempdir().unwrap();
    let nested_length = 259 - directory.path().as_os_str().len() - DATABASE_FILE.len() - 2;
    let root = directory.path().join("d".repeat(nested_length));
    assert_eq!(root.join(DATABASE_FILE).as_os_str().len(), 259);

    RssStore::open(&root).unwrap();
}

fn metadata(source_id: &str, name: &str, category: &str, sort_order: i64) -> RssSourceMetadata {
    metadata_in_group(source_id, name, category, RssSourceGroup::China, sort_order)
}

fn metadata_in_group(
    source_id: &str,
    name: &str,
    category: &str,
    source_group: RssSourceGroup,
    sort_order: i64,
) -> RssSourceMetadata {
    RssSourceMetadata {
        source_id: source_id.into(),
        name: name.into(),
        category: category.into(),
        source_group,
        sort_order,
    }
}

fn item(
    guid: Option<&str>,
    original_url: &str,
    title: &str,
    published_at_ms: Option<i64>,
) -> RssFeedItem {
    RssFeedItem {
        guid: guid.map(str::to_owned),
        original_url: original_url.into(),
        title: title.into(),
        author: Some("作者".into()),
        published_at_ms,
    }
}

fn commit(source_id: &str, now_ms: i64, items: Vec<RssFeedItem>) -> RssFeedCommit {
    RssFeedCommit {
        source_id: source_id.into(),
        validators: RssHttpValidators {
            etag: Some(format!("\"v{now_ms}\"")),
            last_modified: Some("Sun, 19 Jul 2026 00:00:00 GMT".into()),
        },
        items,
        now_ms,
        next_poll_at_ms: now_ms + 600_000,
    }
}

fn stored_identities(store: &RssStore, source_id: &str) -> Vec<(Option<String>, String, String)> {
    let mut statement = store
        .connection
        .prepare(
            "SELECT guid,original_url,title FROM rss_articles
             WHERE source_id=?1 ORDER BY original_url",
        )
        .unwrap();
    statement
        .query_map([source_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

#[test]
fn source_failure_snapshot_survives_restart_and_success_clears_only_that_source() {
    let dir = tempdir().unwrap();
    {
        let mut store = RssStore::open(dir.path()).unwrap();
        store
            .apply_registry(&[metadata("source-a", "Source A", "Business", 0)], 1)
            .unwrap();
        store
            .save_failure("source-a", "feed_host_unavailable", 2, 3)
            .unwrap();
    }
    let mut store = RssStore::open(dir.path()).unwrap();
    let source = store.catalog().unwrap().sources.remove(0);
    assert_eq!(source.failure.as_ref().unwrap().version, 1);
    assert_eq!(
        source.failure.as_ref().unwrap().code,
        "feed_host_unavailable"
    );
    assert_eq!(source.failure.as_ref().unwrap().occurred_at_ms, 2);

    store
        .save_not_modified("source-a", &RssHttpValidators::default(), 4, 5)
        .unwrap();
    assert!(store.catalog().unwrap().sources[0].failure.is_none());
}

#[test]
fn store_uses_isolated_database_and_persists_after_reopen() {
    let root = tempdir().unwrap();
    {
        let mut store = RssStore::open(root.path()).unwrap();
        assert_eq!(store.schema_version().unwrap(), 3);
        store
            .apply_registry(&[metadata("a", "来源甲", "宏观", 0)], 1_000)
            .unwrap();
        store
            .save_feed_success(&commit(
                "a",
                2_000,
                vec![item(None, "https://news.example/1", "文章一", None)],
            ))
            .unwrap();
    }
    assert!(root.path().join(DATABASE_FILE).is_file());
    assert!(!root.path().join("wechat-v1.sqlite3").exists());
    assert_eq!(
        RssStore::open(root.path())
            .unwrap()
            .list_articles(&RssArticleQuery::default())
            .unwrap()
            .data
            .len(),
        1
    );
}

#[test]
fn feed_merge_prefers_guid_then_normalized_url() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(
            &[
                metadata("a", "来源甲", "宏观", 0),
                metadata("b", "来源乙", "产业", 1),
            ],
            1_000,
        )
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            2_000,
            vec![item(
                Some("guid-1"),
                "https://news.example/1#fragment",
                "文章一",
                Some(10),
            )],
        ))
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            3_000,
            vec![item(
                Some("guid-1"),
                "https://news.example/1",
                "文章一（更新）",
                Some(10),
            )],
        ))
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            4_000,
            vec![item(
                Some("guid-2"),
                "https://news.example/2#first",
                "文章二",
                None,
            )],
        ))
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            5_000,
            vec![item(
                Some("guid-2-rotated"),
                "https://news.example/2#second",
                "文章二（更新）",
                None,
            )],
        ))
        .unwrap();
    store
        .save_feed_success(&commit(
            "b",
            6_000,
            vec![item(None, "https://news.example/1", "另一来源文章", None)],
        ))
        .unwrap();

    let all = store.list_articles(&RssArticleQuery::default()).unwrap();
    assert_eq!(all.data.len(), 3);
    let macro_articles = store
        .list_articles(&RssArticleQuery {
            source_group: None,
            category: Some("宏观".into()),
            offset: 0,
            limit: 50,
        })
        .unwrap();
    assert_eq!(macro_articles.data.len(), 2);
    assert!(
        macro_articles
            .data
            .iter()
            .any(|article| article.title == "文章一（更新）")
    );
    let article_two = macro_articles
        .data
        .iter()
        .find(|article| article.title == "文章二（更新）")
        .unwrap();
    assert_eq!(article_two.original_url, "https://news.example/2");
    assert_eq!(article_two.published_at_ms, None);
    assert_eq!(article_two.first_seen_at_ms, 4_000);
}

#[test]
fn feed_merge_reconciles_different_guid_and_url_owners() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(&[metadata("a", "来源甲", "宏观", 0)], 1_000)
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            2_000,
            vec![
                item(Some("guid-1"), "https://news.example/1", "旧文章一", None),
                item(Some("guid-2"), "https://news.example/2", "旧文章二", None),
            ],
        ))
        .unwrap();

    assert_eq!(
        store
            .save_feed_success(&commit(
                "a",
                3_000,
                vec![item(
                    Some("guid-1"),
                    "https://news.example/2",
                    "当前文章二",
                    Some(30),
                )],
            ))
            .unwrap(),
        0
    );

    assert_eq!(
        stored_identities(&store, "a"),
        vec![
            (None, "https://news.example/1".into(), "旧文章一".into(),),
            (
                Some("guid-1".into()),
                "https://news.example/2".into(),
                "当前文章二".into(),
            ),
        ]
    );
    let source = store.catalog().unwrap().sources.remove(0);
    assert_eq!(source.last_success_at_ms, Some(3_000));
}

#[test]
fn feed_merge_reconciles_guid_rotation_in_either_item_order() {
    let orders = [
        vec![
            ("guid-2", "https://news.example/3", "当前文章三"),
            ("guid-1", "https://news.example/2", "当前文章二"),
            ("guid-3", "https://news.example/1", "当前文章一"),
        ],
        vec![
            ("guid-3", "https://news.example/1", "当前文章一"),
            ("guid-1", "https://news.example/2", "当前文章二"),
            ("guid-2", "https://news.example/3", "当前文章三"),
        ],
    ];

    for order in orders {
        let root = tempdir().unwrap();
        let mut store = RssStore::open(root.path()).unwrap();
        store
            .apply_registry(&[metadata("a", "来源甲", "宏观", 0)], 1_000)
            .unwrap();
        store
            .save_feed_success(&commit(
                "a",
                2_000,
                vec![
                    item(Some("guid-1"), "https://news.example/1", "旧文章一", None),
                    item(Some("guid-2"), "https://news.example/2", "旧文章二", None),
                    item(Some("guid-3"), "https://news.example/3", "旧文章三", None),
                ],
            ))
            .unwrap();
        let current = order
            .into_iter()
            .map(|(guid, url, title)| item(Some(guid), url, title, None))
            .collect();

        store
            .save_feed_success(&commit("a", 3_000, current))
            .unwrap();

        assert_eq!(
            stored_identities(&store, "a"),
            vec![
                (
                    Some("guid-3".into()),
                    "https://news.example/1".into(),
                    "当前文章一".into(),
                ),
                (
                    Some("guid-1".into()),
                    "https://news.example/2".into(),
                    "当前文章二".into(),
                ),
                (
                    Some("guid-2".into()),
                    "https://news.example/3".into(),
                    "当前文章三".into(),
                ),
            ]
        );
    }
}

#[test]
fn catalog_uses_active_categories() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(
            &[
                metadata("a", "来源甲", "宏观", 1),
                metadata("b", "来源乙", "产业", 0),
                metadata("c", "来源丙", "宏观", 2),
            ],
            1_000,
        )
        .unwrap();
    assert_eq!(
        store
            .catalog()
            .unwrap()
            .categories
            .iter()
            .map(|category| category.category.as_str())
            .collect::<Vec<_>>(),
        vec!["产业", "宏观"]
    );
    store
        .apply_registry(&[metadata("b", "来源乙", "产业", 0)], 3_000)
        .unwrap();

    let catalog = store.catalog().unwrap();
    assert_eq!(catalog.categories.len(), 1);
    assert_eq!(catalog.categories[0].category, "产业");
    assert_eq!(catalog.categories[0].source_count, 1);
    assert_eq!(
        catalog
            .sources
            .iter()
            .filter(|source| source.active)
            .count(),
        1
    );
}

#[test]
fn store_accepts_duplicate_names_for_distinct_source_ids() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(
            &[
                metadata("a", "同名来源", "宏观", 0),
                metadata("b", "同名来源", "产业", 1),
            ],
            1_000,
        )
        .unwrap();

    let catalog = store.catalog().unwrap();
    assert_eq!(
        catalog
            .sources
            .iter()
            .filter(|source| source.active)
            .count(),
        2
    );
    assert_eq!(
        catalog
            .sources
            .iter()
            .filter(|source| source.name == "同名来源")
            .count(),
        2
    );
}

#[test]
fn category_reassignment_preserves_article_identity() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(&[metadata("a", "来源甲", "旧分类", 0)], 1_000)
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            2_000,
            vec![item(
                Some("stable-guid"),
                "https://news.example/stable",
                "分类迁移文章",
                None,
            )],
        ))
        .unwrap();
    let before = store
        .list_articles(&RssArticleQuery::default())
        .unwrap()
        .data
        .into_iter()
        .next()
        .unwrap();

    store
        .apply_registry(&[metadata("a", "来源甲", "新分类", 0)], 3_000)
        .unwrap();

    let catalog = store.catalog().unwrap();
    assert_eq!(catalog.categories.len(), 1);
    assert_eq!(catalog.categories[0].category, "新分类");
    let after = store
        .list_articles(&RssArticleQuery {
            category: Some("新分类".into()),
            ..RssArticleQuery::default()
        })
        .unwrap()
        .data
        .into_iter()
        .next()
        .unwrap();
    assert_eq!(after.article_id, before.article_id);
    assert_eq!(after.category, "新分类");
}

#[test]
fn article_lists_hide_inactive_source_history() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(
            &[
                metadata("a", "来源甲", "宏观", 0),
                metadata("b", "来源乙", "宏观", 1),
            ],
            1_000,
        )
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            2_000,
            vec![item(None, "https://news.example/a", "停用来源文章", None)],
        ))
        .unwrap();
    store
        .save_feed_success(&commit(
            "b",
            3_000,
            vec![item(None, "https://news.example/b", "当前来源文章", None)],
        ))
        .unwrap();
    store
        .apply_registry(&[metadata("b", "来源乙", "宏观", 0)], 4_000)
        .unwrap();

    let all = store.list_articles(&RssArticleQuery::default()).unwrap();
    assert_eq!(all.data.len(), 1);
    assert_eq!(all.data[0].title, "当前来源文章");

    let category = store
        .list_articles(&RssArticleQuery {
            source_group: None,
            category: Some("宏观".into()),
            offset: 0,
            limit: 50,
        })
        .unwrap();
    assert_eq!(category.data.len(), 1);
    assert_eq!(category.data[0].title, "当前来源文章");
}

#[test]
fn article_paging_defaults_to_fifty_and_caps_at_two_hundred() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(&[metadata("a", "来源甲", "宏观", 0)], 1_000)
        .unwrap();
    let items = (0..205)
        .map(|index| {
            item(
                Some(&format!("guid-{index}")),
                &format!("https://news.example/{index}"),
                &format!("文章{index}"),
                Some(index),
            )
        })
        .collect();
    store.save_feed_success(&commit("a", 2_000, items)).unwrap();

    let first = store.list_articles(&RssArticleQuery::default()).unwrap();
    assert_eq!(first.data.len(), 50);
    assert_eq!(first.next_offset, Some(50));
    let capped = store
        .list_articles(&RssArticleQuery {
            source_group: None,
            category: None,
            offset: 0,
            limit: 500,
        })
        .unwrap();
    assert_eq!(capped.data.len(), 200);
    assert_eq!(capped.next_offset, Some(200));
}

#[test]
fn version_one_migration_preserves_history_without_fabricating_group() {
    let root = tempdir().unwrap();
    let path = root.path().join(DATABASE_FILE);
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .execute_batch(crate::rss::schema::SCHEMA_V1)
        .unwrap();
    connection.pragma_update(None, "user_version", 1).unwrap();
    connection
        .execute(
            "INSERT INTO rss_sources (
                source_id,name,category,sort_order,active,next_poll_at_ms
             ) VALUES ('legacy','旧来源','宏观',0,1,1000)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO rss_articles (
                article_id,source_id,original_url,title,first_seen_at_ms,last_seen_at_ms
             ) VALUES (
                'article','legacy','https://news.example/legacy','旧文章',1000,1000
             )",
            [],
        )
        .unwrap();
    drop(connection);

    let store = RssStore::open(root.path()).unwrap();
    assert_eq!(store.schema_version().unwrap(), 3);
    assert_eq!(store.catalog().unwrap().sources[0].source_group, None);
    assert_eq!(
        store
            .list_articles(&RssArticleQuery::default())
            .unwrap()
            .data
            .len(),
        1
    );
}

#[test]
fn version_two_migration_backfills_failure_snapshot_and_leaves_success_empty() {
    let root = tempdir().unwrap();
    let path = root.path().join(DATABASE_FILE);
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .execute_batch(crate::rss::schema::SCHEMA_V2)
        .unwrap();
    connection.pragma_update(None, "user_version", 2).unwrap();
    connection
        .execute(
            "INSERT INTO rss_sources
             (source_id,name,category,source_group,sort_order,active,last_attempt_at_ms,
              consecutive_failures,last_error_code,next_poll_at_ms)
             VALUES ('failed','失败来源','宏观','CHINA',0,1,42,1,'legacy_failure',100),
                    ('success','成功来源','宏观','CHINA',1,1,43,0,NULL,100)",
            [],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO rss_articles
         (article_id,source_id,original_url,title,first_seen_at_ms,last_seen_at_ms)
         VALUES ('retained-article','failed','https://news.example/retained','保留文章',40,42)",
            [],
        )
        .unwrap();
    drop(connection);

    let store = RssStore::open(root.path()).unwrap();
    assert_eq!(store.schema_version().unwrap(), 3);
    let catalog = store.catalog().unwrap();
    let failed = catalog
        .sources
        .iter()
        .find(|source| source.source_id == "failed")
        .unwrap();
    assert_eq!(
        failed
            .failure
            .as_ref()
            .map(|failure| (failure.code.as_str(), failure.occurred_at_ms)),
        Some(("legacy_failure", 42))
    );
    assert!(
        catalog
            .sources
            .iter()
            .find(|source| source.source_id == "success")
            .unwrap()
            .failure
            .is_none()
    );
    drop(store);
    let reopened = RssStore::open(root.path()).unwrap();
    let articles = reopened.list_articles(&RssArticleQuery::default()).unwrap();
    assert_eq!(articles.data.len(), 1);
    assert_eq!(articles.data[0].article_id, "retained-article");
    assert_eq!(articles.data[0].title, "保留文章");
    assert_eq!(reopened.schema_version().unwrap(), 3);
}

#[test]
fn article_queries_combine_source_group_and_category() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(
            &[
                metadata_in_group(
                    "cn-shared",
                    "中国共享",
                    "共享行业",
                    RssSourceGroup::China,
                    0,
                ),
                metadata_in_group(
                    "global-shared",
                    "海外共享",
                    "共享行业",
                    RssSourceGroup::Global,
                    1,
                ),
                metadata_in_group("cn-only", "中国独有", "中国行业", RssSourceGroup::China, 2),
                metadata_in_group(
                    "global-only",
                    "海外独有",
                    "海外行业",
                    RssSourceGroup::Global,
                    3,
                ),
            ],
            1_000,
        )
        .unwrap();
    for (source_id, title, published_at_ms) in [
        ("cn-shared", "中国共享文章", 400),
        ("global-shared", "海外共享文章", 300),
        ("cn-only", "中国独有文章", 200),
        ("global-only", "海外独有文章", 100),
    ] {
        store
            .save_feed_success(&commit(
                source_id,
                2_000,
                vec![item(
                    Some(source_id),
                    &format!("https://news.example/{source_id}"),
                    title,
                    Some(published_at_ms),
                )],
            ))
            .unwrap();
    }

    let titles = |query: RssArticleQuery| {
        store
            .list_articles(&query)
            .unwrap()
            .data
            .into_iter()
            .map(|article| article.title)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        titles(RssArticleQuery::default()),
        vec![
            "中国共享文章",
            "海外共享文章",
            "中国独有文章",
            "海外独有文章"
        ]
    );
    assert_eq!(
        titles(RssArticleQuery {
            source_group: Some(RssSourceGroup::China),
            ..RssArticleQuery::default()
        }),
        vec!["中国共享文章", "中国独有文章"]
    );
    assert_eq!(
        titles(RssArticleQuery {
            category: Some("共享行业".into()),
            ..RssArticleQuery::default()
        }),
        vec!["中国共享文章", "海外共享文章"]
    );
    assert_eq!(
        titles(RssArticleQuery {
            source_group: Some(RssSourceGroup::Global),
            category: Some("共享行业".into()),
            ..RssArticleQuery::default()
        }),
        vec!["海外共享文章"]
    );

    let first = store
        .list_articles(&RssArticleQuery {
            source_group: None,
            category: Some("共享行业".into()),
            offset: 0,
            limit: 1,
        })
        .unwrap();
    assert_eq!(first.data[0].title, "中国共享文章");
    assert_eq!(first.next_offset, Some(1));
    let second = store
        .list_articles(&RssArticleQuery {
            source_group: None,
            category: Some("共享行业".into()),
            offset: first.next_offset.unwrap(),
            limit: 1,
        })
        .unwrap();
    assert_eq!(second.data[0].title, "海外共享文章");
    assert_eq!(second.next_offset, None);
}

#[test]
fn source_group_reassignment_preserves_article_identity() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(
            &[metadata_in_group(
                "stable",
                "稳定来源",
                "共享行业",
                RssSourceGroup::China,
                0,
            )],
            1_000,
        )
        .unwrap();
    store
        .save_feed_success(&commit(
            "stable",
            2_000,
            vec![item(
                Some("stable-guid"),
                "https://news.example/stable",
                "区域迁移文章",
                None,
            )],
        ))
        .unwrap();
    let china = store
        .list_articles(&RssArticleQuery {
            source_group: Some(RssSourceGroup::China),
            ..RssArticleQuery::default()
        })
        .unwrap();
    let article_id = china.data[0].article_id.clone();

    store
        .apply_registry(
            &[metadata_in_group(
                "stable",
                "稳定来源",
                "共享行业",
                RssSourceGroup::Global,
                0,
            )],
            3_000,
        )
        .unwrap();

    assert!(
        store
            .list_articles(&RssArticleQuery {
                source_group: Some(RssSourceGroup::China),
                ..RssArticleQuery::default()
            })
            .unwrap()
            .data
            .is_empty()
    );
    let global = store
        .list_articles(&RssArticleQuery {
            source_group: Some(RssSourceGroup::Global),
            ..RssArticleQuery::default()
        })
        .unwrap();
    assert_eq!(global.data[0].article_id, article_id);
}

#[test]
fn validators_success_failure_and_due_order_are_persistent() {
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    store
        .apply_registry(
            &[
                metadata("a", "来源甲", "宏观", 1),
                metadata("b", "来源乙", "产业", 0),
            ],
            1_000,
        )
        .unwrap();
    store
        .save_feed_success(&commit(
            "a",
            2_000,
            vec![item(None, "https://news.example/a", "文章", None)],
        ))
        .unwrap();
    store
        .save_not_modified(
            "a",
            &RssHttpValidators {
                etag: Some("\"v2\"".into()),
                last_modified: Some("new-date".into()),
            },
            3_000,
            4_000,
        )
        .unwrap();
    assert_eq!(
        store
            .list_articles(&RssArticleQuery::default())
            .unwrap()
            .data
            .len(),
        1
    );
    store.save_failure("b", "http_503", 2_500, 3_500).unwrap();
    store.save_failure("b", "http_503", 3_000, 3_500).unwrap();
    drop(store);

    let store = RssStore::open(root.path()).unwrap();
    let due = store.due_sources(4_000, 10).unwrap();
    assert_eq!(due[0].source_id, "b");
    assert_eq!(due[0].consecutive_failures, 2);
    assert_eq!(due[1].source_id, "a");
    assert_eq!(due[1].etag.as_deref(), Some("\"v2\""));
    assert_eq!(due[1].last_modified.as_deref(), Some("new-date"));
    let catalog = store.catalog().unwrap();
    let succeeded = catalog
        .sources
        .iter()
        .find(|source| source.source_id == "a")
        .unwrap();
    assert_eq!(succeeded.last_success_at_ms, Some(3_000));
    let failed = catalog
        .sources
        .iter()
        .find(|source| source.source_id == "b")
        .unwrap();
    assert_eq!(failed.last_error_code.as_deref(), Some("http_503"));
}

#[test]
fn rss_poll_lease_cannot_collide_with_wechat_and_honors_ownership() {
    assert_ne!(POLL_LEASE, "wechat-rss-poller");
    let root = tempdir().unwrap();
    let mut store = RssStore::open(root.path()).unwrap();
    assert!(store.try_acquire_poll_lease("first", 1_000, 2_000).unwrap());
    assert!(
        !store
            .try_acquire_poll_lease("second", 1_500, 2_500)
            .unwrap()
    );
    store.release_poll_lease("second").unwrap();
    assert!(
        !store
            .try_acquire_poll_lease("second", 1_500, 2_500)
            .unwrap()
    );
    store.release_poll_lease("first").unwrap();
    assert!(
        store
            .try_acquire_poll_lease("second", 1_500, 2_500)
            .unwrap()
    );
}

#[test]
fn stored_failure_snapshot_uses_the_public_timestamp_bound() {
    let invalid = format!(
        r#"{{"version":1,"code":"failed","occurredAtMs":{}}}"#,
        MAX_PUBLIC_TIMESTAMP_MS + 1
    );
    assert!(decode_failure_snapshot(&invalid).is_err());
}

/// Real process interruption before migration commit in rollback-journal mode.
/// This does not establish a hot journal, WAL, power loss, Windows, or a historical writer.
#[test]
fn killed_version_two_migration_rolls_back_and_reopens_with_history() {
    const CHILD_ROOT: &str = "CATALYST_RSS_MIGRATION_CHILD_ROOT";
    const CASE: &str =
        "rss::store::tests::killed_version_two_migration_rolls_back_and_reopens_with_history";
    if let Some(root) = std::env::var_os(CHILD_ROOT) {
        // The parent holds the reader lock until this process has been killed.
        let result = RssStore::open(std::path::PathBuf::from(root));
        panic!("migration child unexpectedly returned before interruption: {result:?}");
    }

    struct ChildGuard(std::process::Child);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    let root = tempdir().unwrap();
    let path = root.path().join(DATABASE_FILE);
    let connection = rusqlite::Connection::open(&path).unwrap();
    connection
        .pragma_update(None, "journal_mode", "DELETE")
        .unwrap();
    connection
        .execute_batch(crate::rss::schema::SCHEMA_V2)
        .unwrap();
    connection
        .execute_batch(
            "PRAGMA user_version=2;
         INSERT INTO rss_sources
         (source_id,name,category,source_group,sort_order,active,last_attempt_at_ms,
          consecutive_failures,last_error_code,next_poll_at_ms)
         VALUES ('retained','保留来源','宏观','CHINA',0,1,42,1,'legacy_failure',100);
         INSERT INTO rss_articles
         (article_id,source_id,original_url,title,first_seen_at_ms,last_seen_at_ms)
         VALUES ('retained-article','retained','https://news.example/retained','保留文章',40,42);",
        )
        .unwrap();
    connection
        .execute_batch("BEGIN; SELECT * FROM rss_sources;")
        .unwrap();

    let mut child = ChildGuard(
        std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", CASE, "--nocapture"])
            .env(CHILD_ROOT, root.path())
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let journal = root.path().join(format!("{DATABASE_FILE}-journal"));
    loop {
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "migration child exited before commit barrier"
        );
        // Journal pages prove migration writes began. The parent's SHARED transaction blocks
        // commit, whose EXCLUSIVE lock precedes journal-header sync. Do not require a hot header
        // or use a second reader in this process to infer another process's lock state.
        let journal_has_pages = std::fs::metadata(&journal).is_ok_and(|value| value.len() > 512);
        if journal_has_pages {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no rollback journal pages before deadline"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    child.0.kill().unwrap();
    assert!(!child.0.wait().unwrap().success());
    connection.execute_batch("ROLLBACK;").unwrap();
    drop(connection);

    let backups = std::fs::read_dir(root.path().join(".schema-backups"))
        .unwrap()
        .map(|entry| entry.unwrap().path().join(DATABASE_FILE))
        .filter(|candidate| candidate.is_file())
        .collect::<Vec<_>>();
    assert_eq!(backups.len(), 1);
    let backup = rusqlite::Connection::open_with_flags(
        &backups[0],
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        backup
            .pragma_query_value(None, "integrity_check", |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        backup
            .query_row(
                "SELECT title FROM rss_articles WHERE article_id='retained-article'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
        "保留文章"
    );
    drop(backup);

    // The production opener is the first reader of the interrupted source database.
    for _ in 0..2 {
        let store = RssStore::open(root.path()).unwrap();
        assert_eq!(store.schema_version().unwrap(), 3);
        let catalog = store.catalog().unwrap();
        let failure = catalog.sources[0].failure.as_ref().unwrap();
        assert_eq!(
            (failure.code.as_str(), failure.occurred_at_ms),
            ("legacy_failure", 42)
        );
        let articles = store.list_articles(&RssArticleQuery::default()).unwrap();
        assert_eq!(articles.data.len(), 1);
        assert_eq!(articles.data[0].article_id, "retained-article");
        assert_eq!(articles.data[0].title, "保留文章");
    }
}
