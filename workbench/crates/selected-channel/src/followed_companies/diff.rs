use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::normalize::{is_display_field, normalized_value, parse_rmb_amount};
use super::{ChangeKind, CompanyModule, EventSeverity, ModuleRow, StructuredField};

pub fn event_severity(
    module: CompanyModule,
    field_key: &str,
    change: ChangeKind,
    before: Option<&str>,
    after: Option<&str>,
) -> EventSeverity {
    match (module, field_key, change) {
        (CompanyModule::Overview, "status", ChangeKind::Changed)
            if before
                .zip(after)
                .is_some_and(|(old, new)| status_worsened(old, new)) =>
        {
            EventSeverity::Attention
        }
        (CompanyModule::Registration, "legalRepresentative", ChangeKind::Changed)
        | (CompanyModule::Registration, "registeredCapital", ChangeKind::Decreased)
        | (CompanyModule::ActualController, _, _)
        | (CompanyModule::Shareholders, _, _)
        | (CompanyModule::ControlledCompanies, _, _) => EventSeverity::Attention,
        _ => EventSeverity::Normal,
    }
}

#[derive(Debug)]
pub(crate) struct AtomicChange {
    pub severity: EventSeverity,
    pub change_kind: ChangeKind,
    pub row_id: String,
    pub field_key: String,
    pub field_label: String,
    pub before: Option<Value>,
    pub after: Option<Value>,
}

pub(crate) fn atomic_changes(
    module: CompanyModule,
    old_rows: &[ModuleRow],
    new_rows: &[ModuleRow],
) -> Vec<AtomicChange> {
    if module == CompanyModule::PeerAnalysis {
        return Vec::new();
    }
    let old = old_rows
        .iter()
        .map(|row| (row.row_id.as_str(), row))
        .collect::<BTreeMap<_, _>>();
    let new = new_rows
        .iter()
        .map(|row| (row.row_id.as_str(), row))
        .collect::<BTreeMap<_, _>>();
    let row_ids = old
        .keys()
        .chain(new.keys())
        .copied()
        .collect::<BTreeSet<_>>();
    let mut changes = Vec::new();

    for row_id in row_ids {
        match (old.get(row_id), new.get(row_id)) {
            (None, Some(row)) => push_row_change(
                &mut changes,
                module,
                row,
                ChangeKind::Added,
                None,
                eventful_object(&row.fields),
            ),
            (Some(row), None) => push_row_change(
                &mut changes,
                module,
                row,
                ChangeKind::Removed,
                eventful_object(&row.fields),
                None,
            ),
            (Some(before), Some(after)) => {
                field_changes(&mut changes, module, row_id, &before.fields, &after.fields)
            }
            (None, None) => {}
        }
    }
    changes
}

pub(crate) fn semantic_hash(module: CompanyModule, rows: &[ModuleRow]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(module.as_str().as_bytes());
    let sorted = rows
        .iter()
        .map(|row| (row.row_id.as_str(), row))
        .collect::<BTreeMap<_, _>>();
    for (row_id, row) in sorted {
        hasher.update([0]);
        hasher.update(row_id.as_bytes());
        let fields = row
            .fields
            .iter()
            .filter(|field| !is_display_field(&field.key))
            .map(|field| (field.key.as_str(), field))
            .collect::<BTreeMap<_, _>>();
        for (key, field) in fields {
            hasher.update([0]);
            hasher.update(key.as_bytes());
            hasher.update([0]);
            hasher.update(normalized_value(key, &field.value).as_bytes());
        }
    }
    hex::encode(hasher.finalize())
}

pub(crate) fn event_id(
    run_id: &str,
    code: &str,
    module: CompanyModule,
    schema_version: i64,
    sequence: u64,
    change: &AtomicChange,
) -> String {
    let mut hasher = Sha256::new();
    for part in [
        run_id,
        code,
        module.as_str(),
        change.row_id.as_str(),
        change.field_key.as_str(),
    ] {
        hasher.update(part.as_bytes());
        hasher.update([0]);
    }
    hasher.update(schema_version.to_be_bytes());
    hasher.update(sequence.to_be_bytes());
    hasher.update(change.change_kind.as_str().as_bytes());
    if let Some(value) = &change.before {
        hasher.update(value.to_string().as_bytes());
    }
    hasher.update([0]);
    if let Some(value) = &change.after {
        hasher.update(value.to_string().as_bytes());
    }
    hex::encode(hasher.finalize())
}

fn field_changes(
    changes: &mut Vec<AtomicChange>,
    module: CompanyModule,
    row_id: &str,
    before: &[StructuredField],
    after: &[StructuredField],
) {
    let before = fields_by_key(before);
    let after = fields_by_key(after);
    let keys = before
        .keys()
        .chain(after.keys())
        .copied()
        .collect::<BTreeSet<_>>();
    for key in keys {
        if is_display_field(key) {
            continue;
        }
        let old = before.get(key).copied();
        let new = after.get(key).copied();
        if old.zip(new).is_some_and(|(old, new)| {
            normalized_value(key, &old.value) == normalized_value(key, &new.value)
        }) {
            continue;
        }
        let change_kind = match (old, new) {
            (None, Some(_)) => ChangeKind::Added,
            (Some(_), None) => ChangeKind::Removed,
            (Some(old), Some(new)) if capital_decreased(key, &old.value, &new.value) => {
                ChangeKind::Decreased
            }
            (Some(_), Some(_)) => ChangeKind::Changed,
            (None, None) => continue,
        };
        let before_value = old.map(|field| Value::String(field.value.clone()));
        let after_value = new.map(|field| Value::String(field.value.clone()));
        changes.push(AtomicChange {
            severity: event_severity(
                module,
                key,
                change_kind,
                old.map(|field| field.value.as_str()),
                new.map(|field| field.value.as_str()),
            ),
            change_kind,
            row_id: row_id.to_owned(),
            field_key: key.to_owned(),
            field_label: new
                .or(old)
                .map_or_else(|| key.to_owned(), |field| field.label.clone()),
            before: before_value,
            after: after_value,
        });
    }
}

fn fields_by_key(fields: &[StructuredField]) -> BTreeMap<&str, &StructuredField> {
    fields
        .iter()
        .map(|field| (field.key.as_str(), field))
        .collect()
}

fn push_row_change(
    changes: &mut Vec<AtomicChange>,
    module: CompanyModule,
    row: &ModuleRow,
    change_kind: ChangeKind,
    before: Option<Value>,
    after: Option<Value>,
) {
    if before.is_none() && after.is_none() {
        return;
    }
    changes.push(AtomicChange {
        severity: event_severity(module, "__row__", change_kind, None, None),
        change_kind,
        row_id: row.row_id.clone(),
        field_key: "__row__".to_owned(),
        field_label: "记录".to_owned(),
        before,
        after,
    });
}

fn eventful_object(fields: &[StructuredField]) -> Option<Value> {
    let object = fields
        .iter()
        .filter(|field| !is_display_field(&field.key))
        .map(|field| (field.key.clone(), Value::String(field.value.clone())))
        .collect::<Map<_, _>>();
    (!object.is_empty()).then_some(Value::Object(object))
}

fn capital_decreased(key: &str, before: &str, after: &str) -> bool {
    key == "registeredCapital"
        && parse_rmb_amount(before)
            .zip(parse_rmb_amount(after))
            .is_some_and(|(old, new)| new < old)
}

fn status_worsened(before: &str, after: &str) -> bool {
    const NORMAL: &[&str] = &["存续", "在业", "开业", "在营"];
    const ABNORMAL: &[&str] = &["吊销", "注销", "清算", "停业", "迁出"];
    let before = super::normalize_text(before);
    let after = super::normalize_text(after);
    NORMAL.contains(&before.as_str()) && ABNORMAL.contains(&after.as_str())
}
