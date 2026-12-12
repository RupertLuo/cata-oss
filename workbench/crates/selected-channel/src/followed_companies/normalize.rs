use sha2::{Digest, Sha256};

use super::{CompanyModule, StructuredField};

pub fn normalize_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn stable_row_id(module: CompanyModule, fields: &[StructuredField]) -> String {
    for key in stable_source_id_fields() {
        if let Some(field) = fields
            .iter()
            .find(|field| field.key == *key && !normalize_text(&field.value).is_empty())
        {
            return hash_row_identity(module, std::iter::once(field));
        }
    }
    let preferred = business_key_fields(module);
    let mut selected = fields
        .iter()
        .filter(|field| preferred.contains(&field.key.as_str()))
        .collect::<Vec<_>>();
    selected.sort_by(|left, right| left.key.cmp(&right.key));
    hash_row_identity(module, selected)
}

fn hash_row_identity<'a>(
    module: CompanyModule,
    fields: impl IntoIterator<Item = &'a StructuredField>,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(module.as_str().as_bytes());
    for field in fields {
        hasher.update([0]);
        hasher.update(field.key.as_bytes());
        hasher.update([0]);
        hasher.update(normalized_value(&field.key, &field.value).as_bytes());
    }
    hex::encode(hasher.finalize())
}

pub(crate) fn is_display_field(key: &str) -> bool {
    matches!(
        key,
        "tags"
            | "tag"
            | "labels"
            | "introduction"
            | "briefIntroduction"
            | "description"
            | "phone"
            | "telephone"
            | "contactPhone"
            | "email"
            | "contactEmail"
            | "website"
            | "officialWebsite"
            | "qccUrl"
    )
}

pub(crate) fn normalized_value(key: &str, value: &str) -> String {
    if key == "registeredCapital"
        && let Some(amount) = parse_rmb_amount(value)
    {
        return format!("rmb-fen:{amount}");
    }
    normalize_text(value)
}

pub(crate) fn parse_rmb_amount(value: &str) -> Option<u128> {
    let compact = normalize_text(value)
        .replace([' ', ','], "")
        .replace('，', "");
    let upper = compact.to_ascii_uppercase();
    if [
        "美元", "港元", "欧元", "日元", "英镑", "USD", "HKD", "EUR", "JPY", "GBP", "$", "US$",
    ]
    .iter()
    .any(|currency| upper.contains(currency))
    {
        return None;
    }

    let mut numeric = upper.as_str();
    for marker in ["人民币", "RMB", "CNY", "￥", "¥"] {
        numeric = numeric.strip_prefix(marker).unwrap_or(numeric);
    }
    for marker in ["人民币", "RMB", "CNY"] {
        numeric = numeric.strip_suffix(marker).unwrap_or(numeric);
    }
    let (numeric, multiplier) = if let Some(value) = numeric.strip_suffix("亿元") {
        (value, 100_000_000_u128)
    } else if let Some(value) = numeric.strip_suffix('亿') {
        (value, 100_000_000)
    } else if let Some(value) = numeric.strip_suffix("万元") {
        (value, 10_000)
    } else if let Some(value) = numeric.strip_suffix('万') {
        (value, 10_000)
    } else if let Some(value) = numeric.strip_suffix('元') {
        (value, 1)
    } else {
        return None;
    };
    decimal_to_fen(numeric, multiplier)
}

fn decimal_to_fen(value: &str, multiplier: u128) -> Option<u128> {
    if value.is_empty() || value.starts_with('-') {
        return None;
    }
    let mut parts = value.split('.');
    let whole = parts.next()?;
    let fraction = parts.next();
    if parts.next().is_some()
        || whole.is_empty()
        || !whole.bytes().all(|byte| byte.is_ascii_digit())
        || fraction
            .is_some_and(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    let fraction = fraction.unwrap_or("");
    let scale = 10_u128.checked_pow(u32::try_from(fraction.len()).ok()?)?;
    let numerator = whole
        .parse::<u128>()
        .ok()?
        .checked_mul(scale)?
        .checked_add(if fraction.is_empty() {
            0
        } else {
            fraction.parse::<u128>().ok()?
        })?;
    let scaled = numerator.checked_mul(multiplier)?.checked_mul(100)?;
    (scaled % scale == 0).then_some(scaled / scale)
}

fn business_key_fields(module: CompanyModule) -> &'static [&'static str] {
    match module {
        CompanyModule::Shareholders => &["name", "shareholderType"],
        CompanyModule::KeyPersonnel => &["name", "position"],
        CompanyModule::OutwardInvestments | CompanyModule::ControlledCompanies => {
            &["name", "region"]
        }
        CompanyModule::ChangeRecords => &["changedAt", "changeDate", "item"],
        CompanyModule::Branches => &["name", "region"],
        CompanyModule::ActualController => &["name"],
        _ => &[],
    }
}

fn stable_source_id_fields() -> &'static [&'static str] {
    &[
        "rowId",
        "id",
        "qccKeyNo",
        "keyNo",
        "unifiedSocialCreditCode",
    ]
}
