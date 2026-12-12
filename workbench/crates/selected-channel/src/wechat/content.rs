use std::borrow::Cow;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use ammonia::{Builder, UrlRelative};
use base64::Engine;
use sha2::{Digest, Sha256};

use crate::wechat::{
    ARTICLE_ASSETS_TOTAL_MAX_BYTES, ARTICLE_MAX_BYTES, ASSET_MAX_BYTES, ArticleError,
    ArticleTransport, LOCAL_ARTICLE_MAX_BYTES, ParsedWechatArticle, WechatArticle,
    WechatArticleMetadata, parse_article_resource,
};

pub(crate) struct StagedContent {
    pub staging_path: PathBuf,
    pub metadata: WechatArticleMetadata,
    pub html_relative_path: String,
    pub content_hash: String,
}

pub(crate) async fn stage_download(
    transport: &dyn ArticleTransport,
    article: &WechatArticle,
    root: &Path,
) -> Result<StagedContent, ArticleError> {
    safe_component(&article.article_id)?;
    let original_url =
        reqwest::Url::parse(&article.original_url).map_err(|_| ArticleError::InvalidContent)?;
    let resource = transport
        .fetch(original_url, ARTICLE_MAX_BYTES)
        .await
        .map_err(|_| ArticleError::Transport)?;
    let parsed = parse_article_resource(resource)?;
    let staging_parent = root.join("content/.staging");
    std::fs::create_dir_all(&staging_parent).map_err(|_| ArticleError::Filesystem)?;
    let staging_path = staging_parent.join(random_token()?);
    std::fs::create_dir(&staging_path).map_err(|_| ArticleError::Filesystem)?;

    let result = write_staged_content(transport, article, parsed, &staging_path).await;
    match result {
        Ok(content) => Ok(content),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&staging_path);
            Err(error)
        }
    }
}

async fn write_staged_content(
    transport: &dyn ArticleTransport,
    article: &WechatArticle,
    parsed: ParsedWechatArticle,
    staging_path: &Path,
) -> Result<StagedContent, ArticleError> {
    let mut body = parsed.body_html;
    for blocked in parsed.blocked_asset_urls {
        body = body.replace(&blocked, "");
    }

    let mut total_asset_bytes = 0_usize;
    let mut hasher = Sha256::new();
    for asset in &parsed.assets {
        let resource = transport
            .fetch(asset.url.clone(), ASSET_MAX_BYTES)
            .await
            .map_err(|_| ArticleError::InvalidAsset)?;
        total_asset_bytes = total_asset_bytes
            .checked_add(resource.body.len())
            .filter(|total| *total <= ARTICLE_ASSETS_TOTAL_MAX_BYTES)
            .ok_or(ArticleError::InvalidAsset)?;
        let content_type = image_content_type(resource.content_type.as_deref())?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(&resource.body);
        let data_url = format!("data:{content_type};base64,{encoded}");
        body = replace_asset_reference(&body, asset.url.as_str(), &data_url);
    }

    let sanitized_body = sanitize_article_body(&body);
    let escaped_title = ammonia::clean_text(&parsed.metadata.title);
    let html = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{escaped_title}</title><style>{ARTICLE_CSS}</style></head><body><article><h1>{escaped_title}</h1><div id=\"js_content\">{sanitized_body}</div></article></body></html>"
    );
    if html.len() > LOCAL_ARTICLE_MAX_BYTES {
        return Err(ArticleError::InvalidContent);
    }
    std::fs::write(staging_path.join("article.html"), &html)
        .map_err(|_| ArticleError::Filesystem)?;
    hasher.update(html.as_bytes());

    let relative_root = format!("content/{}", article.article_id);
    Ok(StagedContent {
        staging_path: staging_path.to_path_buf(),
        metadata: parsed.metadata,
        html_relative_path: format!("{relative_root}/article.html"),
        content_hash: hex::encode(hasher.finalize()),
    })
}

fn replace_asset_reference(body: &str, remote: &str, local: &str) -> String {
    let mut updated = body.to_owned();
    for candidate in [remote.to_owned(), remote.replace('&', "&amp;")] {
        updated = updated.replace(
            &format!("data-src=\"{candidate}\""),
            &format!("src=\"{local}\""),
        );
        updated = updated.replace(&format!("src=\"{candidate}\""), &format!("src=\"{local}\""));
        updated = updated.replace(&candidate, local);
    }
    updated
}

fn sanitize_article_body(body: &str) -> String {
    let mut builder = Builder::default();
    builder
        .url_relative(UrlRelative::PassThrough)
        .add_url_schemes(&["data"])
        .add_tags(&["section"])
        .generic_attributes(HashSet::from(["style"]))
        .attribute_filter(|_, attribute, value| match attribute {
            "style" => sanitize_inline_style(value),
            _ => Some(Cow::Borrowed(value)),
        })
        .rm_tag_attributes("a", &["href", "hreflang"])
        .rm_tag_attributes("blockquote", &["cite"])
        .rm_tag_attributes("del", &["cite"])
        .rm_tag_attributes("ins", &["cite"])
        .rm_tag_attributes("q", &["cite"]);
    builder.clean(body).to_string()
}

fn sanitize_inline_style(value: &str) -> Option<Cow<'_, str>> {
    if value.len() > 8_192 {
        return None;
    }
    let mut retained = Vec::new();
    for declaration in value
        .split(';')
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        let normalized = declaration.to_ascii_lowercase();
        if [
            "url(",
            "image-set(",
            "@import",
            "expression(",
            "javascript:",
            "data:",
            "behavior:",
            "-moz-binding",
        ]
        .iter()
        .any(|token| normalized.contains(token))
        {
            continue;
        }
        retained.push(declaration);
    }
    if retained.is_empty() {
        None
    } else {
        Some(Cow::Owned(retained.join(";")))
    }
}

fn image_content_type(content_type: Option<&str>) -> Result<&'static str, ArticleError> {
    let mime = content_type
        .and_then(|value| value.split(';').next())
        .map(str::trim);
    match mime {
        Some(value) if value.eq_ignore_ascii_case("image/jpeg") => Ok("image/jpeg"),
        Some(value) if value.eq_ignore_ascii_case("image/png") => Ok("image/png"),
        Some(value) if value.eq_ignore_ascii_case("image/gif") => Ok("image/gif"),
        Some(value) if value.eq_ignore_ascii_case("image/webp") => Ok("image/webp"),
        _ => Err(ArticleError::InvalidAsset),
    }
}

fn safe_component(value: &str) -> Result<(), ArticleError> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.contains('/')
        || value.contains('\\')
        || value.contains('\0')
    {
        return Err(ArticleError::Filesystem);
    }
    Ok(())
}

fn random_token() -> Result<String, ArticleError> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| ArticleError::Filesystem)?;
    Ok(hex::encode(bytes))
}

const ARTICLE_CSS: &str = "html{color-scheme:light}body{margin:0;background:#fff;color:#1f2328;font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;line-height:1.75}article{max-width:760px;margin:0 auto;padding:32px 24px 72px}h1{font-size:28px;line-height:1.35;margin:0 0 28px}#js_content{visibility:visible!important;opacity:1!important}#js_content>:first-child{visibility:visible!important;opacity:1!important}#js_content img{max-width:100%!important;height:auto!important}pre{overflow:auto}table{max-width:100%;border-collapse:collapse}td,th{border:1px solid #ddd;padding:6px}";
