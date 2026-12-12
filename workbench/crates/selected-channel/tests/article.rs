use catalyst_selected_channel::wechat::{ArticleError, parse_wechat_article};

#[test]
fn wechat_adapter_extracts_metadata_body_and_allowed_assets() {
    let parsed = parse_wechat_article(include_str!("fixtures/wechat_article.html")).unwrap();

    assert_eq!(parsed.metadata.title, "测试微信文章");
    assert_eq!(parsed.metadata.summary.as_deref(), Some("这是文章摘要"));
    assert_eq!(parsed.metadata.author_name.as_deref(), Some("测试作者"));
    assert_eq!(
        parsed.metadata.cover_url.as_deref(),
        Some("https://mmbiz.qpic.cn/mmbiz_jpg/cover/0?wx_fmt=jpeg")
    );
    assert_eq!(parsed.metadata.published_at_ms, Some(1_783_861_260_000));
    assert_eq!(
        parsed.metadata.original_published_at_ms,
        Some(1_783_774_800_000)
    );
    assert_eq!(parsed.metadata.is_original, Some(true));
    assert_eq!(
        parsed.metadata.source_nickname.as_deref(),
        Some("测试公众号")
    );
    assert_eq!(
        parsed.metadata.source_username.as_deref(),
        Some("gh_0123456789ab")
    );
    assert_eq!(parsed.metadata.source_alias.as_deref(), Some("test_alias"));
    assert_eq!(parsed.metadata.source_biz.as_deref(), Some("MzA_TEST_BIZ"));
    assert_eq!(parsed.metadata.source_mid.as_deref(), Some("1234567890"));
    assert_eq!(parsed.metadata.source_idx, Some(1));
    assert_eq!(
        parsed.metadata.source_sn.as_deref(),
        Some("abcdef0123456789")
    );
    assert!(parsed.body_html.contains("这是需要保存的正文"));
    assert_eq!(parsed.assets.len(), 1);
    assert_eq!(
        parsed.assets[0].url.as_str(),
        "https://mmbiz.qpic.cn/mmbiz_png/example/640?wx_fmt=png"
    );
}

#[test]
fn wechat_adapter_uses_display_and_rfc3339_time_fallbacks() {
    let display = parse_wechat_article(
        r#"<html><head><meta property="og:title" content="显示时间"><script>
        var create_time = "2026-07-12 21:01";
        </script></head><body><div id="js_content">正文</div></body></html>"#,
    )
    .unwrap();
    assert_eq!(display.metadata.published_at_ms, Some(1_783_861_260_000));

    let rfc3339 = parse_wechat_article(
        r#"<html><head><meta property="og:title" content="标准时间">
        <meta property="article:published_time" content="2026-07-11T13:00:00Z">
        </head><body><div id="js_content">正文</div></body></html>"#,
    )
    .unwrap();
    assert_eq!(rfc3339.metadata.published_at_ms, Some(1_783_774_800_000));
}

#[test]
fn wechat_adapter_extracts_current_page_object_timestamps() {
    let parsed = parse_wechat_article(
        r#"<html><head><meta property="og:title" content="当前页面语法"><script>
        const appmsg = {
          create_time: '2026-07-09 21:31',
          ori_create_time: '1783603880' * 1,
          create_timestamp: '1783603880' * 1,
        };
        var create_time = "1783603880" * 1;
        var ct = "1783603880";
        </script></head><body><div id="js_content">正文</div></body></html>"#,
    )
    .unwrap();

    assert_eq!(parsed.metadata.published_at_ms, Some(1_783_603_880_000));
    assert_eq!(
        parsed.metadata.original_published_at_ms,
        Some(1_783_603_880_000)
    );
}

#[test]
fn wechat_adapter_keeps_invalid_or_unknown_metadata_empty() {
    let parsed = parse_wechat_article(
        r#"<html><head><meta property="og:title" content="最小文章"><script>
        var create_timestamp = "999999999999";
        var copyright_stat = "11";
        </script></head><body><div id="js_content">正文</div></body></html>"#,
    )
    .unwrap();

    assert_eq!(parsed.metadata.published_at_ms, None);
    assert_eq!(parsed.metadata.original_published_at_ms, None);
    assert_eq!(parsed.metadata.is_original, None);
    assert_eq!(parsed.metadata.summary, None);
    assert_eq!(parsed.metadata.source_username, None);
}

#[test]
fn wechat_adapter_recognizes_an_explicit_repost_label() {
    let parsed = parse_wechat_article(
        r#"<html><head><meta property="og:title" content="转载文章"></head><body>
        <span id="copyright_logo">转载</span><div id="js_content">正文</div>
        </body></html>"#,
    )
    .unwrap();

    assert_eq!(parsed.metadata.is_original, Some(false));
}

#[test]
fn wechat_adapter_rejects_verification_or_unrecognized_pages() {
    let error =
        parse_wechat_article("<html><title>环境异常</title><body>验证</body></html>").unwrap_err();

    assert!(matches!(error, ArticleError::UnsupportedPage));
}

#[test]
fn wechat_adapter_keeps_invalid_assets_out_of_the_download_manifest() {
    let parsed =
        parse_wechat_article(include_str!("fixtures/wechat_article_malicious.html")).unwrap();

    assert_eq!(parsed.assets.len(), 1);
    assert_eq!(parsed.assets[0].url.host_str(), Some("mmbiz.qpic.cn"));
}
