#![forbid(unsafe_code)]

pub(crate) const MAX_PUBLIC_TIMESTAMP_MS: i64 = 8_640_000_000_000_000;

pub mod followed_companies;
pub mod home;
pub mod rss;
pub mod wechat;

pub mod feed_text;
