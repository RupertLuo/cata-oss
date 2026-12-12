mod support;

use std::fs;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use catalyst_selected_channel::wechat::{
    CategoryAssignment, SearchCandidate, SearchSourceState, ServiceError, SubscribeRequest,
    UNCATEGORIZED_ID, WechatServerClient,
};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use support::account_scoped::{PRODUCT_ACCOUNT_ID, WechatService};
use tempfile::tempdir;

#[derive(Clone)]
struct CatalogState {
    catalog: Arc<Mutex<Value>>,
    subscribe_bodies: Arc<Mutex<Vec<Value>>>,
}

async fn catalog(State(state): State<CatalogState>) -> Json<Value> {
    Json(state.catalog.lock().unwrap().clone())
}

#[tokio::test]
async fn refresh_merges_by_fakeid_without_overwriting_local_category_assignment() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(catalog_value(
            14,
            "军工航天",
            "太空与网络",
            "MzA3ODMxNTIxMA==",
            "__BASE_URL__",
        ))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        replace_base_url(&server_state.catalog, &base_url);
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();

    let first = service.refresh_catalog().await.unwrap();
    let original = first.accounts[0].clone();
    assert!(!original.subscribed);
    assert_eq!(original.category_assignment, CategoryAssignment::Server);
    assert_eq!(category_name(&first, &original.category_id), "军工航天");

    let with_user_category = service.create_category("重点跟踪".into()).unwrap();
    let user_category = with_user_category
        .categories
        .iter()
        .find(|category| category.display_name == "重点跟踪")
        .unwrap()
        .category_id
        .clone();
    service
        .assign_category(
            original.account_id.clone(),
            Some(user_category.clone()),
            false,
        )
        .unwrap();
    *state.catalog.lock().unwrap() = catalog_value(
        15,
        "新服务分类",
        "太空与网络（更新）",
        "MzA3ODMxNTIxMA==",
        &server.base_url,
    );

    let refreshed = service.refresh_catalog().await.unwrap();
    let merged = &refreshed.accounts[0];
    assert_eq!(merged.account_id, original.account_id);
    assert_eq!(merged.nickname, "太空与网络（更新）");
    assert_eq!(merged.category_id, user_category);
    assert_eq!(merged.category_assignment, CategoryAssignment::User);
    assert_eq!(refreshed.accounts.len(), 1);

    let restored = service
        .assign_category(merged.account_id.clone(), None, true)
        .unwrap();
    let restored_account = &restored.accounts[0];
    assert_eq!(
        restored_account.category_assignment,
        CategoryAssignment::Server
    );
    assert_eq!(
        category_name(&restored, &restored_account.category_id),
        "新服务分类"
    );
}

#[tokio::test]
async fn category_mutations_move_accounts_without_changing_subscription() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(catalog_value(
            14,
            "军工航天",
            "太空与网络",
            "fakeid-1",
            "__BASE_URL__",
        ))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        replace_base_url(&server_state.catalog, &base_url);
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();
    let catalog = service.refresh_catalog().await.unwrap();
    let account_id = catalog.accounts[0].account_id.clone();
    service
        .subscribe(SubscribeRequest::Catalog {
            account_id: account_id.clone(),
        })
        .await
        .unwrap();
    let catalog = service.create_category("自定义".into()).unwrap();
    let category_id = catalog
        .categories
        .iter()
        .find(|category| category.display_name == "自定义")
        .unwrap()
        .category_id
        .clone();
    service
        .rename_category(category_id.clone(), "自定义改名".into())
        .unwrap();
    service
        .assign_category(account_id.clone(), Some(category_id.clone()), false)
        .unwrap();

    let deleted = service.delete_category(category_id).unwrap();

    let account = deleted
        .accounts
        .iter()
        .find(|account| account.account_id == account_id)
        .unwrap();
    assert_eq!(account.category_id, UNCATEGORIZED_ID);
    assert!(account.subscribed);
    assert_eq!(state.subscribe_bodies.lock().unwrap().len(), 0);

    let server_category = deleted
        .categories
        .iter()
        .find(|category| category.server_category_id == Some(14))
        .unwrap()
        .category_id
        .clone();
    let hidden = service.delete_category(server_category).unwrap();
    assert!(
        hidden
            .categories
            .iter()
            .any(|category| category.server_category_id == Some(14) && category.hidden)
    );
}

#[tokio::test]
async fn only_search_add_calls_server_subscribe_and_new_source_starts_uncategorized() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(json!({"success": true, "data": []}))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        let subscribe_state = server_state.clone();
        let response_state = server_state.clone();
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .route(
                "/api/rss/subscribe",
                post(move |State(state): State<CatalogState>, Json(body): Json<Value>| {
                    let base_url = base_url.clone();
                    let response_state = response_state.clone();
                    async move {
                        state.subscribe_bodies.lock().unwrap().push(body.clone());
                        *response_state.catalog.lock().unwrap() = json!({
                            "success": true,
                            "data": [{
                                "fakeid": body["fakeid"],
                                "nickname": body["nickname"],
                                "alias": body["alias"],
                                "head_img": body["head_img"],
                                "category_id": null,
                                "category_name": null,
                                "rss_url": format!("{base_url}/api/rss/{}", body["fakeid"].as_str().unwrap())
                            }]
                        });
                        Json(json!({
                            "success": true,
                            "data": {
                                "fakeid": body["fakeid"],
                                "nickname": body["nickname"],
                                "alias": body["alias"],
                                "head_img": body["head_img"],
                                "category_id": null,
                                "category_name": null,
                                "rss_url": format!("{base_url}/api/rss/{}", body["fakeid"].as_str().unwrap())
                            }
                        }))
                    }
                }),
            )
            .with_state(subscribe_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();

    let selected = service
        .subscribe(SubscribeRequest::Search {
            candidate: SearchCandidate {
                fakeid: "new-fakeid".into(),
                nickname: "新增公众号".into(),
                alias: "new-account".into(),
                avatar_url: "https://mmbiz.qlogo.cn/new/0".into(),
                source_state: SearchSourceState::New,
            },
        })
        .await
        .unwrap();

    assert_eq!(state.subscribe_bodies.lock().unwrap().len(), 1);
    assert_eq!(selected.accounts.len(), 1);
    assert!(selected.accounts[0].subscribed);
    assert_eq!(selected.accounts[0].category_id, UNCATEGORIZED_ID);

    let added = selected.accounts[0].clone();
    let catalog = service.create_category("用户分类".into()).unwrap();
    let user_category = catalog
        .categories
        .iter()
        .find(|category| category.display_name == "用户分类")
        .unwrap()
        .category_id
        .clone();
    service
        .assign_category(added.account_id.clone(), Some(user_category.clone()), false)
        .unwrap();
    *state.catalog.lock().unwrap() = catalog_value(
        20,
        "目录分类",
        "新增公众号（目录更新）",
        "new-fakeid",
        &server.base_url,
    );

    let merged = service.refresh_catalog().await.unwrap();
    assert_eq!(merged.accounts.len(), 1);
    assert_eq!(merged.accounts[0].account_id, added.account_id);
    assert_eq!(merged.accounts[0].server_category_id, Some(20));
    assert_eq!(merged.accounts[0].category_id, user_category);
    assert!(merged.accounts[0].server_present);
}

#[tokio::test]
async fn missing_public_sources_preserve_local_state_without_periodic_resubmission() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(json!({"success": true, "data": []}))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        *server_state.catalog.lock().unwrap() = two_account_catalog(&base_url);
        let response_base_url = base_url.clone();
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .route(
                "/api/rss/subscribe",
                post(
                    move |State(state): State<CatalogState>, Json(body): Json<Value>| {
                        let base_url = response_base_url.clone();
                        async move {
                            state.subscribe_bodies.lock().unwrap().push(body.clone());
                            Json(json!({
                                "success": true,
                                "data": {
                                    "fakeid": body["fakeid"],
                                    "nickname": body["nickname"],
                                    "alias": body["alias"],
                                    "head_img": body["head_img"],
                                    "category_id": null,
                                    "category_name": null,
                                    "rss_url": format!("{base_url}/api/rss/{}", body["fakeid"].as_str().unwrap())
                                }
                            }))
                        }
                    },
                ),
            )
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service =
        WechatService::open(&root, WechatServerClient::new(&server.base_url).unwrap()).unwrap();
    let initial = service.refresh_catalog().await.unwrap();
    let subscribed = initial
        .accounts
        .iter()
        .find(|account| account.fakeid == "managed-fakeid")
        .unwrap()
        .clone();
    let unsubscribed = initial
        .accounts
        .iter()
        .find(|account| account.fakeid == "untouched-fakeid")
        .unwrap()
        .clone();
    service
        .set_subscription(subscribed.account_id.clone(), true, false)
        .unwrap();
    service
        .set_subscription(unsubscribed.account_id.clone(), false, false)
        .unwrap();
    let with_category = service.create_category("用户分类".into()).unwrap();
    let category_id = with_category
        .categories
        .iter()
        .find(|category| category.display_name == "用户分类")
        .unwrap()
        .category_id
        .clone();
    service
        .assign_category(
            subscribed.account_id.clone(),
            Some(category_id.clone()),
            false,
        )
        .unwrap();
    insert_downloaded_article(&root, &subscribed.account_id, "preserved-article");
    *state.catalog.lock().unwrap() = json!({"success": true, "data": []});

    let refreshed = service.refresh_catalog().await.unwrap();

    let retained = refreshed
        .accounts
        .iter()
        .find(|account| account.account_id == subscribed.account_id)
        .unwrap();
    assert!(retained.subscribed);
    assert!(retained.server_present);
    assert_eq!(retained.category_id, category_id);
    assert_eq!(retained.category_assignment, CategoryAssignment::User);
    let retained_unsubscribed = refreshed
        .accounts
        .iter()
        .find(|account| account.account_id == unsubscribed.account_id)
        .unwrap();
    assert!(!retained_unsubscribed.subscribed);
    assert!(retained_unsubscribed.server_present);
    assert!(state.subscribe_bodies.lock().unwrap().is_empty());
    assert_eq!(article_count(&root), 1);
    assert!(
        root.join("content/preserved-article/article.html")
            .is_file()
    );
}

#[tokio::test]
async fn catalog_refresh_removes_only_untouched_missing_accounts() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(json!({"success": true, "data": []}))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        *server_state.catalog.lock().unwrap() = two_account_catalog(&base_url);
        let response_base_url = base_url.clone();
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .route(
                "/api/rss/subscribe",
                post(
                    move |State(state): State<CatalogState>, Json(body): Json<Value>| {
                        let base_url = response_base_url.clone();
                        async move {
                            state.subscribe_bodies.lock().unwrap().push(body.clone());
                            Json(json!({
                                "success": true,
                                "data": {
                                    "fakeid": body["fakeid"],
                                    "nickname": body["nickname"],
                                    "alias": body["alias"],
                                    "head_img": body["head_img"],
                                    "category_id": null,
                                    "category_name": null,
                                    "rss_url": format!("{base_url}/api/rss/{}", body["fakeid"].as_str().unwrap())
                                }
                            }))
                        }
                    },
                ),
            )
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();
    let first = service.refresh_catalog().await.unwrap();
    service
        .set_subscription(first.accounts[0].account_id.clone(), true, false)
        .unwrap();
    *state.catalog.lock().unwrap() = json!({"success": true, "data": []});

    let refreshed = service.refresh_catalog().await.unwrap();

    assert_eq!(refreshed.accounts.len(), 1);
    assert_eq!(
        refreshed.accounts[0].account_id,
        first.accounts[0].account_id
    );
}

#[tokio::test]
async fn bulk_membership_updates_every_retained_account_and_preserves_history_by_default() {
    let (_directory, root, service, _server) = two_account_service().await;
    let catalog = service.refresh_catalog().await.unwrap();
    service.set_all_subscriptions(true, false).unwrap();
    assert!(
        service
            .read_catalog()
            .unwrap()
            .accounts
            .iter()
            .all(|account| account.subscribed)
    );
    insert_downloaded_article(&root, &catalog.accounts[0].account_id, "bulk-article");

    service.set_all_subscriptions(false, false).unwrap();

    let result = service.read_catalog().unwrap();
    assert!(result.accounts.iter().all(|account| !account.subscribed));
    assert_eq!(article_count(&root), 1);
    assert!(root.join("content/bulk-article/article.html").is_file());
}

#[tokio::test]
async fn bulk_clear_history_removes_all_articles() {
    let (_directory, root, service, _server) = two_account_service().await;
    let catalog = service.refresh_catalog().await.unwrap();
    for (index, account) in catalog.accounts.iter().enumerate() {
        insert_downloaded_article(&root, &account.account_id, &format!("bulk-{index}"));
    }

    service.set_all_subscriptions(false, true).unwrap();

    assert_eq!(article_count(&root), 0);
    assert!(!root.join("content/bulk-0").exists());
    assert!(!root.join("content/bulk-1").exists());
}

#[tokio::test]
async fn bulk_clear_history_failure_preserves_membership_database_and_files() {
    let (_directory, root, service, _server) = two_account_service().await;
    let catalog = service.refresh_catalog().await.unwrap();
    service.set_all_subscriptions(true, false).unwrap();
    insert_downloaded_article(&root, &catalog.accounts[0].account_id, "bulk-preserved");
    fs::write(root.join("content/.trash"), "blocks staging").unwrap();

    assert!(service.set_all_subscriptions(false, true).is_err());

    assert_eq!(article_count(&root), 1);
    assert!(root.join("content/bulk-preserved/article.html").is_file());
    assert!(
        service
            .read_catalog()
            .unwrap()
            .accounts
            .iter()
            .all(|account| account.subscribed)
    );
}

#[tokio::test]
async fn local_cancel_preserves_or_explicitly_clears_history_and_files() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(catalog_value(
            14,
            "军工航天",
            "太空与网络",
            "fakeid-1",
            "__BASE_URL__",
        ))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        replace_base_url(&server_state.catalog, &base_url);
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service =
        WechatService::open(&root, WechatServerClient::new(&server.base_url).unwrap()).unwrap();
    let catalog = service.refresh_catalog().await.unwrap();
    let account_id = catalog.accounts[0].account_id.clone();
    service
        .subscribe(SubscribeRequest::Catalog {
            account_id: account_id.clone(),
        })
        .await
        .unwrap();
    insert_downloaded_article(&root, &account_id, "article-1");

    service
        .set_subscription(account_id.clone(), false, false)
        .unwrap();
    assert_eq!(article_count(&root), 1);
    assert!(root.join("content/article-1/article.html").is_file());

    service.set_subscription(account_id, false, true).unwrap();
    assert_eq!(article_count(&root), 0);
    assert!(!root.join("content/article-1").exists());
    assert_eq!(state.subscribe_bodies.lock().unwrap().len(), 0);
}

#[tokio::test]
async fn clear_history_filesystem_failure_preserves_database_and_content() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(catalog_value(
            14,
            "军工航天",
            "太空与网络",
            "fakeid-atomic-clear",
            "__BASE_URL__",
        ))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        replace_base_url(&server_state.catalog, &base_url);
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service =
        WechatService::open(&root, WechatServerClient::new(&server.base_url).unwrap()).unwrap();
    let catalog = service.refresh_catalog().await.unwrap();
    let account_id = catalog.accounts[0].account_id.clone();
    service
        .subscribe(SubscribeRequest::Catalog {
            account_id: account_id.clone(),
        })
        .await
        .unwrap();
    insert_downloaded_article(&root, &account_id, "article-atomic-clear");
    fs::write(root.join("content/.trash"), "blocks trash directory").unwrap();

    assert!(service.set_subscription(account_id, false, true).is_err());

    assert_eq!(article_count(&root), 1);
    assert!(
        root.join("content/article-atomic-clear/article.html")
            .is_file()
    );
}

#[tokio::test]
async fn category_reorder_requires_the_complete_visible_set_and_keeps_system_last() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(catalog_value(
            14,
            "服务分类",
            "公众号",
            "fakeid-1",
            "__BASE_URL__",
        ))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        replace_base_url(&server_state.catalog, &base_url);
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();
    service.refresh_catalog().await.unwrap();
    service.create_category("分类 A".into()).unwrap();
    let catalog = service.create_category("分类 B".into()).unwrap();
    let mut visible = catalog
        .categories
        .iter()
        .filter(|category| !category.hidden && category.category_id != UNCATEGORIZED_ID)
        .map(|category| category.category_id.clone())
        .collect::<Vec<_>>();
    visible.reverse();

    let reordered = service.reorder_categories(visible.clone()).unwrap();

    let actual = reordered
        .categories
        .iter()
        .filter(|category| !category.hidden && category.category_id != UNCATEGORIZED_ID)
        .map(|category| category.category_id.clone())
        .collect::<Vec<_>>();
    assert_eq!(actual, visible);
    assert_eq!(
        reordered.categories.last().unwrap().category_id,
        UNCATEGORIZED_ID
    );
    assert!(
        service
            .reorder_categories(vec![visible[0].clone()])
            .is_err()
    );
}

#[tokio::test]
async fn clear_history_is_only_valid_when_unsubscribing() {
    let state = CatalogState {
        catalog: Arc::new(Mutex::new(catalog_value(
            14,
            "服务分类",
            "公众号",
            "fakeid-1",
            "__BASE_URL__",
        ))),
        subscribe_bodies: Arc::new(Mutex::new(Vec::new())),
    };
    let server_state = state.clone();
    let server = support::spawn(|base_url| async move {
        replace_base_url(&server_state.catalog, &base_url);
        Router::new()
            .route("/api/rss/subscriptions", get(catalog))
            .with_state(server_state)
    })
    .await;
    let directory = tempdir().unwrap();
    let service = WechatService::open(
        directory.path().join("selected-channel"),
        WechatServerClient::new(&server.base_url).unwrap(),
    )
    .unwrap();
    let catalog = service.refresh_catalog().await.unwrap();

    let error = service
        .set_subscription(catalog.accounts[0].account_id.clone(), true, true)
        .unwrap_err();

    assert!(matches!(error, ServiceError::InvalidInput));
}

fn catalog_value(
    category_id: i64,
    category_name: &str,
    nickname: &str,
    fakeid: &str,
    base_url: &str,
) -> Value {
    json!({
        "success": true,
        "data": [{
            "fakeid": fakeid,
            "nickname": nickname,
            "alias": "alias",
            "head_img": "",
            "category_id": category_id,
            "category_name": category_name,
            "rss_url": format!("{base_url}/api/rss/{fakeid}")
        }]
    })
}

fn two_account_catalog(base_url: &str) -> Value {
    json!({"success": true, "data": [
        {
            "fakeid": "managed-fakeid",
            "nickname": "已管理",
            "alias": "managed",
            "head_img": "",
            "category_id": 14,
            "category_name": "分类甲",
            "rss_url": format!("{base_url}/api/rss/managed-fakeid")
        },
        {
            "fakeid": "untouched-fakeid",
            "nickname": "未管理",
            "alias": "untouched",
            "head_img": "",
            "category_id": 15,
            "category_name": "分类乙",
            "rss_url": format!("{base_url}/api/rss/untouched-fakeid")
        }
    ]})
}

async fn two_account_service() -> (
    tempfile::TempDir,
    std::path::PathBuf,
    WechatService,
    support::MockServer,
) {
    let server = support::spawn(|base_url| async move {
        let value = two_account_catalog(&base_url);
        Router::new().route(
            "/api/rss/subscriptions",
            get(move || {
                let value = value.clone();
                async move { Json(value) }
            }),
        )
    })
    .await;
    let directory = tempdir().unwrap();
    let root = directory.path().join("selected-channel");
    let service =
        WechatService::open(&root, WechatServerClient::new(&server.base_url).unwrap()).unwrap();
    (directory, root, service, server)
}

fn replace_base_url(catalog: &Arc<Mutex<Value>>, base_url: &str) {
    let mut value = catalog.lock().unwrap();
    let current = value["data"][0]["rss_url"].as_str().unwrap().to_string();
    value["data"][0]["rss_url"] = Value::String(current.replace("__BASE_URL__", base_url));
}

fn category_name<'a>(
    catalog: &'a catalyst_selected_channel::wechat::WechatCatalog,
    category_id: &str,
) -> &'a str {
    catalog
        .categories
        .iter()
        .find(|category| category.category_id == category_id)
        .unwrap()
        .display_name
        .as_str()
}

fn insert_downloaded_article(root: &std::path::Path, account_id: &str, article_id: &str) {
    let article_root = root.join("content").join(article_id);
    fs::create_dir_all(&article_root).unwrap();
    fs::write(article_root.join("article.html"), "<p>saved</p>").unwrap();
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    connection
        .pragma_update(None, "foreign_keys", "ON")
        .unwrap();
    connection
        .execute(
            "INSERT INTO wechat_articles (
                product_account_id, article_id, account_id, original_url, title, discovered_at_ms,
                parse_status, download_state, html_path,
                created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, '文章', 1, 'ready', 'downloaded', ?5, 1, 1)",
            params![
                PRODUCT_ACCOUNT_ID,
                article_id,
                account_id,
                format!("https://mp.weixin.qq.com/s/{article_id}"),
                format!("content/{article_id}/article.html")
            ],
        )
        .unwrap();
}

fn article_count(root: &std::path::Path) -> i64 {
    let connection = Connection::open(root.join("wechat-v1.sqlite3")).unwrap();
    connection
        .query_row("SELECT COUNT(*) FROM wechat_articles", [], |row| row.get(0))
        .unwrap()
}
