use std::sync::Arc;

use catalyst_selected_channel::followed_companies::{
    CompanyModule, ConfirmedCompany, FollowedCompaniesService, FollowedCompaniesStore,
    ModuleResultKind, ModuleRow, StructuredField,
};
use catalyst_selected_channel::rss::{
    RssFeedCommit, RssFeedItem, RssHttpValidators, RssHubClient, RssService, RssSourceGroup,
    RssSourceMetadata, RssStore,
};
use catalyst_selected_channel::wechat::{
    ArticleQuery, Continuity, FeedCommit, FeedHttpState, FeedItem, ServerAccount,
    WechatArticleMetadata, WechatServerClient,
};

mod support;
use support::account_scoped::{SelectedChannelStore, WechatService};
use support::followed_companies_search_fake::NoopBrowser;

const COMPANY_CODE: &str = "91310000677833266F";

#[test]
fn home_exports_only_committed_local_state() {
    let root = tempfile::tempdir().unwrap();
    let wechat_root = root.path().join("wechat");
    let rss_root = root.path().join("rss");
    let companies_root = root.path().join("followed-companies");

    seed_wechat(&wechat_root);
    seed_rss(&rss_root);
    seed_company(&companies_root);

    let wechat = WechatService::open(
        &wechat_root,
        WechatServerClient::new("http://127.0.0.1:9").unwrap(),
    )
    .unwrap();
    let rss = RssService::open(
        &rss_root,
        RssHubClient::new("http://127.0.0.1:9/rss-hub").unwrap(),
    )
    .unwrap();
    let companies = FollowedCompaniesService::open(&companies_root, Arc::new(NoopBrowser)).unwrap();

    let wechat_export = wechat.export_for_home().unwrap();
    let rss_export = rss.export_for_home().unwrap();
    let company_export = companies.export_for_home().unwrap();

    assert_eq!(wechat_export.articles.len(), 2);
    assert_eq!(wechat_export.downloaded_content.len(), 1);
    assert_eq!(
        wechat_export.downloaded_content[0].html,
        "<article>downloaded</article>"
    );
    assert_eq!(rss_export.articles.len(), 1);
    assert_eq!(
        rss_export.articles[0].original_url,
        "https://news.example/article"
    );
    assert_eq!(company_export.companies.len(), 1);
    let overview = company_export
        .details
        .iter()
        .find(|detail| detail.module == "overview")
        .unwrap();
    assert_eq!(overview.rows[0].fields[0].value, "正式数据-二");
    assert_eq!(company_export.events.len(), 1);
    assert!(
        !serde_json::to_string(&company_export)
            .unwrap()
            .contains("staging-only")
    );
}

#[test]
fn wechat_home_export_fails_when_downloaded_content_is_missing() {
    let root = tempfile::tempdir().unwrap();
    seed_wechat(root.path());
    let article_id = {
        let store = SelectedChannelStore::open(root.path()).unwrap();
        store
            .list_articles(&ArticleQuery {
                limit: 10,
                ..ArticleQuery::default()
            })
            .unwrap()
            .data
            .into_iter()
            .find(|article| article.original_url.ends_with("/downloaded"))
            .unwrap()
            .article_id
    };
    std::fs::remove_file(
        root.path()
            .join("content")
            .join(article_id)
            .join("article.html"),
    )
    .unwrap();
    let service = WechatService::open(
        root.path(),
        WechatServerClient::new("http://127.0.0.1:9").unwrap(),
    )
    .unwrap();

    assert!(service.export_for_home().is_err());
}

fn seed_wechat(root: &std::path::Path) {
    let mut store = SelectedChannelStore::open(root).unwrap();
    store
        .merge_server_catalog(&[ServerAccount {
            fakeid: "fake-id".to_owned(),
            nickname: "本地公众号".to_owned(),
            alias: "local-account".to_owned(),
            avatar_url: "https://images.example/avatar.png".to_owned(),
            server_category_id: Some(1),
            server_category_name: Some("精选".to_owned()),
            discovery_url: "https://mp.weixin.qq.com/s/example".to_owned(),
        }])
        .unwrap();
    let account_id = store.read_catalog().unwrap().accounts[0].account_id.clone();
    store.set_subscription(&account_id, true, false).unwrap();
    store
        .save_feed_success(&FeedCommit {
            account_id,
            items: vec![
                feed_item("downloaded", 2_000),
                feed_item("metadata-only", 1_000),
            ],
            http: FeedHttpState {
                etag: None,
                last_modified: None,
                cache_until_ms: None,
            },
            head_guid: Some("downloaded".to_owned()),
            archive_cursor: None,
            continuity: Continuity::Complete,
            next_due_at_ms: 10_000,
        })
        .unwrap();
    let article = store
        .list_articles(&ArticleQuery {
            limit: 10,
            ..ArticleQuery::default()
        })
        .unwrap()
        .data
        .into_iter()
        .find(|article| article.original_url.ends_with("/downloaded"))
        .unwrap();
    let relative_path = format!("content/{}/article.html", article.article_id);
    let article_dir = root.join("content").join(&article.article_id);
    std::fs::create_dir_all(&article_dir).unwrap();
    std::fs::write(
        article_dir.join("article.html"),
        "<article>downloaded</article>",
    )
    .unwrap();
    store
        .mark_downloaded(
            &article.article_id,
            &WechatArticleMetadata {
                title: "Downloaded".to_owned(),
                summary: None,
                author_name: None,
                cover_url: None,
                published_at_ms: Some(2_000),
                original_published_at_ms: None,
                is_original: None,
                source_biz: None,
                source_mid: None,
                source_idx: None,
                source_sn: None,
                source_nickname: None,
                source_username: None,
                source_alias: None,
            },
            &relative_path,
            &"a".repeat(64),
        )
        .unwrap();
}

fn feed_item(id: &str, published_at_ms: i64) -> FeedItem {
    FeedItem {
        guid: id.to_owned(),
        original_url: reqwest::Url::parse(&format!("https://mp.weixin.qq.com/s/{id}")).unwrap(),
        title: id.to_owned(),
        summary: None,
        author_name: None,
        cover_url: None,
        published_at_ms: Some(published_at_ms),
    }
}

fn seed_rss(root: &std::path::Path) {
    let mut store = RssStore::open(root).unwrap();
    store
        .apply_registry(
            &[RssSourceMetadata {
                source_id: "source".to_owned(),
                name: "本地 RSS".to_owned(),
                category: "科技".to_owned(),
                source_group: RssSourceGroup::China,
                sort_order: 0,
            }],
            1_000,
        )
        .unwrap();
    store
        .save_feed_success(&RssFeedCommit {
            source_id: "source".to_owned(),
            validators: RssHttpValidators::default(),
            items: vec![RssFeedItem {
                guid: Some("article".to_owned()),
                original_url: "https://news.example/article".to_owned(),
                title: "本地文章".to_owned(),
                author: Some("作者".to_owned()),
                published_at_ms: Some(2_000),
            }],
            now_ms: 3_000,
            next_poll_at_ms: 4_000,
        })
        .unwrap();
}

fn seed_company(root: &std::path::Path) {
    let mut store = FollowedCompaniesStore::open(root).unwrap();
    store
        .follow(
            ConfirmedCompany {
                unified_social_credit_code: COMPANY_CODE.to_owned(),
                name: "本地企业".to_owned(),
                qcc_key_no: "qcc-key".to_owned(),
                status: Some("存续".to_owned()),
            },
            1,
        )
        .unwrap();
    commit_company_overview(&mut store, "baseline", "正式数据-一");
    commit_company_overview(&mut store, "changed", "正式数据-二");
    store
        .begin_update_run("staging", &[COMPANY_CODE.to_owned()], 30)
        .unwrap();
    store
        .begin_update_module("staging", COMPANY_CODE, CompanyModule::Overview, 31)
        .unwrap();
    store
        .stage_rows(
            "staging",
            COMPANY_CODE,
            CompanyModule::Overview,
            0,
            &[company_row("staging-only")],
        )
        .unwrap();
}

fn commit_company_overview(store: &mut FollowedCompaniesStore, run_id: &str, value: &str) {
    store
        .begin_update_run(run_id, &[COMPANY_CODE.to_owned()], 10)
        .unwrap();
    store
        .begin_update_module(run_id, COMPANY_CODE, CompanyModule::Overview, 11)
        .unwrap();
    store
        .stage_rows(
            run_id,
            COMPANY_CODE,
            CompanyModule::Overview,
            0,
            &[company_row(value)],
        )
        .unwrap();
    store
        .finalize_staging(
            run_id,
            COMPANY_CODE,
            CompanyModule::Overview,
            1,
            "terminal:direct",
        )
        .unwrap();
    store
        .commit_direct_module(
            run_id,
            COMPANY_CODE,
            CompanyModule::Overview,
            1,
            ModuleResultKind::Ready,
            20,
        )
        .unwrap();
}

fn company_row(value: &str) -> ModuleRow {
    ModuleRow {
        row_id: "overview".to_owned(),
        fields: vec![StructuredField {
            key: "name".to_owned(),
            label: "名称".to_owned(),
            value: value.to_owned(),
        }],
    }
}
