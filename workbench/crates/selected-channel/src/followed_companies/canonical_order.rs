use super::{CompanyModule, ModuleRow};

pub(crate) fn canonicalize_module_rows(module: CompanyModule, rows: &mut [ModuleRow]) {
    if !module.is_table()
        || !rows
            .iter()
            .any(|row| row.fields.iter().any(|field| field.label == "序号"))
    {
        return;
    }

    rows.sort_by_key(|row| match sequence(row) {
        Some(value) => (0_u8, value),
        None => (1_u8, u64::MAX),
    });
}

fn sequence(row: &ModuleRow) -> Option<u64> {
    row.fields
        .iter()
        .find(|field| field.label == "序号")?
        .value
        .trim()
        .parse()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::followed_companies::StructuredField;

    fn row(row_id: &str, sequence: Option<&str>) -> ModuleRow {
        ModuleRow {
            row_id: row_id.to_owned(),
            fields: sequence
                .map(|value| {
                    vec![StructuredField {
                        key: "sequence".to_owned(),
                        label: "序号".to_owned(),
                        value: value.to_owned(),
                    }]
                })
                .unwrap_or_default(),
        }
    }

    #[test]
    fn sorts_numeric_sequences_and_keeps_invalid_rows_stable_at_the_end() {
        let mut rows = vec![
            row("twenty", Some("20")),
            row("invalid-a", Some("未知")),
            row("two-a", Some("2")),
            row("missing", None),
            row("two-b", Some(" 2 ")),
            row("invalid-b", Some("-1")),
        ];

        canonicalize_module_rows(CompanyModule::Shareholders, &mut rows);

        assert_eq!(
            rows.iter()
                .map(|row| row.row_id.as_str())
                .collect::<Vec<_>>(),
            [
                "two-a",
                "two-b",
                "twenty",
                "invalid-a",
                "missing",
                "invalid-b"
            ]
        );
    }

    #[test]
    fn leaves_direct_modules_and_tables_without_sequence_columns_unchanged() {
        let mut direct = vec![row("twenty", Some("20")), row("two", Some("2"))];
        canonicalize_module_rows(CompanyModule::Overview, &mut direct);
        assert_eq!(direct[0].row_id, "twenty");

        let mut table = vec![row("first", None), row("second", None)];
        canonicalize_module_rows(CompanyModule::Branches, &mut table);
        assert_eq!(table[0].row_id, "first");
    }
}
