use std::collections::{BTreeMap, HashMap};

use sha2::{Digest, Sha256};

use super::{
    CompanyModule, ModuleResultKind, ModuleRow, QccDirectModule, QccDirectModuleState,
    QccDirectModules, QccTablePage, StructuredField, stable_row_id,
};

pub(crate) const UPDATE_MODULES: [CompanyModule; 11] = [
    CompanyModule::Overview,
    CompanyModule::Registration,
    CompanyModule::RiskOverview,
    CompanyModule::ActualController,
    CompanyModule::Shareholders,
    CompanyModule::KeyPersonnel,
    CompanyModule::OutwardInvestments,
    CompanyModule::ControlledCompanies,
    CompanyModule::ChangeRecords,
    CompanyModule::Branches,
    CompanyModule::PeerAnalysis,
];

pub(crate) const TABLE_MODULES: [CompanyModule; 6] = [
    CompanyModule::Shareholders,
    CompanyModule::KeyPersonnel,
    CompanyModule::OutwardInvestments,
    CompanyModule::ControlledCompanies,
    CompanyModule::ChangeRecords,
    CompanyModule::Branches,
];

pub(crate) fn direct_module(
    modules: &QccDirectModules,
    module: CompanyModule,
) -> Option<&QccDirectModule> {
    match module {
        CompanyModule::Overview => Some(&modules.overview),
        CompanyModule::Registration => Some(&modules.registration),
        CompanyModule::RiskOverview => Some(&modules.risk_overview),
        CompanyModule::ActualController => Some(&modules.actual_controller),
        CompanyModule::PeerAnalysis => Some(&modules.peer_analysis),
        _ => None,
    }
}

pub(crate) fn direct_result_for(
    company_module: CompanyModule,
    module: &QccDirectModule,
) -> DirectResult {
    match module.state {
        QccDirectModuleState::Ready => DirectResult {
            kind: ModuleResultKind::Ready,
            rows: if company_module == CompanyModule::ActualController {
                actual_controller_rows(&module.fields).unwrap_or_else(|| {
                    vec![ModuleRow {
                        row_id: "direct:staged".to_owned(),
                        fields: module.fields.clone(),
                    }]
                })
            } else {
                vec![ModuleRow {
                    row_id: "direct:staged".to_owned(),
                    fields: module.fields.clone(),
                }]
            },
        },
        QccDirectModuleState::Empty => DirectResult {
            kind: ModuleResultKind::Empty,
            rows: Vec::new(),
        },
        QccDirectModuleState::Unavailable => DirectResult {
            kind: ModuleResultKind::Unavailable,
            rows: Vec::new(),
        },
        QccDirectModuleState::Failed => DirectResult {
            kind: ModuleResultKind::Failed,
            rows: Vec::new(),
        },
    }
}

fn actual_controller_rows(fields: &[StructuredField]) -> Option<Vec<ModuleRow>> {
    let mut grouped = BTreeMap::<usize, Vec<StructuredField>>::new();
    for field in fields {
        let suffix = field.key.strip_prefix("controller.")?;
        let (index, key) = suffix.split_once('.')?;
        let index = index.parse::<usize>().ok()?;
        grouped.entry(index).or_default().push(StructuredField {
            key: key.to_owned(),
            label: field.label.clone(),
            value: field.value.clone(),
        });
    }
    if grouped.is_empty() {
        return None;
    }
    Some(
        grouped
            .into_values()
            .map(|fields| ModuleRow {
                row_id: stable_row_id(CompanyModule::ActualController, &fields),
                fields,
            })
            .collect(),
    )
}

pub(crate) fn table_rows(
    module: CompanyModule,
    page: &QccTablePage,
) -> Result<Vec<ModuleRow>, CollectorError> {
    if (page.headers.is_empty() && !page.rows.is_empty())
        || page.rows.iter().any(|row| row.len() != page.headers.len())
    {
        return Err(CollectorError::InvalidPage);
    }
    let mut key_counts = HashMap::<String, usize>::new();
    let keys = page
        .headers
        .iter()
        .enumerate()
        .map(|(index, label)| {
            let base = field_key(label, index);
            let count = key_counts.entry(base.clone()).or_default();
            let key = if *count == 0 {
                base
            } else {
                format!("{base}_{}", *count + 1)
            };
            *count += 1;
            key
        })
        .collect::<Vec<_>>();
    Ok(page
        .rows
        .iter()
        .map(|cells| {
            let fields = cells
                .iter()
                .enumerate()
                .map(|(index, value)| StructuredField {
                    key: keys[index].clone(),
                    label: page.headers[index].clone(),
                    value: value.clone(),
                })
                .collect::<Vec<_>>();
            ModuleRow {
                row_id: stable_row_id(module, &fields),
                fields,
            }
        })
        .collect())
}

pub(crate) fn disambiguate_row_ids(
    rows: &mut [ModuleRow],
    occurrences: &mut HashMap<String, usize>,
) {
    for row in rows {
        let base = row.row_id.clone();
        let occurrence = occurrences.entry(base.clone()).or_default();
        *occurrence += 1;
        if *occurrence > 1 {
            row.row_id = format!("{base}:{}", *occurrence);
        }
    }
}

pub(crate) fn page_fingerprint(page: &QccTablePage) -> String {
    let mut hasher = Sha256::new();
    hasher.update(page.module.as_bytes());
    hasher.update([0]);
    for header in &page.headers {
        hasher.update(header.as_bytes());
        hasher.update([0]);
    }
    for row in &page.rows {
        hasher.update([1]);
        for cell in row {
            hasher.update(cell.as_bytes());
            hasher.update([0]);
        }
    }
    hex::encode(hasher.finalize())
}

pub(crate) fn table_identity_matches(module: CompanyModule, page: &QccTablePage) -> bool {
    let title = match module {
        CompanyModule::Shareholders => "股东信息",
        CompanyModule::KeyPersonnel => "主要人员",
        CompanyModule::OutwardInvestments => "对外投资",
        CompanyModule::ControlledCompanies => "控制企业",
        CompanyModule::ChangeRecords => "变更记录",
        CompanyModule::Branches => "分支机构",
        _ => return false,
    };
    page.module == module.as_str() && page.module_title == title
}

pub(crate) fn page_marker(value: &str) -> Result<(usize, usize), CollectorError> {
    let (current, total) = value.split_once('/').ok_or(CollectorError::InvalidPage)?;
    let current = current
        .parse::<usize>()
        .map_err(|_| CollectorError::InvalidPage)?;
    let total = total
        .parse::<usize>()
        .map_err(|_| CollectorError::InvalidPage)?;
    if current == 0 || total == 0 || current > total || value != format!("{current}/{total}") {
        return Err(CollectorError::InvalidPage);
    }
    Ok((current, total))
}

pub(crate) struct DirectResult {
    pub kind: ModuleResultKind,
    pub rows: Vec<ModuleRow>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CollectorError {
    InvalidPage,
}

fn field_key(label: &str, index: usize) -> String {
    match label.trim() {
        "序号" => "sequence".to_owned(),
        "股东"
        | "股东名称"
        | "姓名"
        | "人员姓名"
        | "主要人员姓名"
        | "名称"
        | "企业名称"
        | "公司名称"
        | "控制企业名称"
        | "分支机构名称"
        | "被投资企业名称" => "name".to_owned(),
        "股东类型" => "shareholderType".to_owned(),
        "职务" | "职位" => "position".to_owned(),
        "统一社会信用代码" => "unifiedSocialCreditCode".to_owned(),
        "地区" | "所属地区" | "省份" => "region".to_owned(),
        "变更日期" | "变更时间" => "changedAt".to_owned(),
        "变更项目" | "变更事项" => "item".to_owned(),
        "变更前" | "变更前内容" => "before".to_owned(),
        "变更后" | "变更后内容" => "after".to_owned(),
        "持股比例" => "shareholdingRatio".to_owned(),
        "股东标签" => "shareholderTags".to_owned(),
        "身份标签" => "identityTags".to_owned(),
        "关联企业数" => "relatedCompaniesCount".to_owned(),
        "国籍/地区" => "nationalityOrRegion".to_owned(),
        "认缴出资额" => "subscribedCapital".to_owned(),
        "注册资本" => "registeredCapital".to_owned(),
        "成立日期" => "establishedOn".to_owned(),
        _ => format!("column{}", index + 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sequence_header_uses_the_canonical_field_key() {
        assert_eq!(field_key("序号", 4), "sequence");
    }

    #[test]
    fn controlled_company_names_produce_distinct_row_identities() {
        let page = QccTablePage {
            module: "controlled_companies".to_owned(),
            module_title: "控制企业".to_owned(),
            headers: vec![
                "序号".to_owned(),
                "控制企业名称".to_owned(),
                "所属地区".to_owned(),
            ],
            rows: vec![
                vec![
                    "1".to_owned(),
                    "甲公司".to_owned(),
                    "福建省厦门市".to_owned(),
                ],
                vec![
                    "2".to_owned(),
                    "乙公司".to_owned(),
                    "福建省厦门市".to_owned(),
                ],
            ],
            public_total: 2,
            page_marker: "1/1".to_owned(),
            has_next: false,
            next_disabled: true,
        };

        let rows = table_rows(CompanyModule::ControlledCompanies, &page).unwrap();

        assert_ne!(rows[0].row_id, rows[1].row_id);
    }

    #[test]
    fn an_empty_module_does_not_require_invented_headers() {
        let page = QccTablePage {
            module: "branches".to_owned(),
            module_title: "分支机构".to_owned(),
            headers: Vec::new(),
            rows: Vec::new(),
            public_total: 0,
            page_marker: "1/1".to_owned(),
            has_next: false,
            next_disabled: true,
        };

        assert_eq!(table_rows(CompanyModule::Branches, &page).unwrap(), vec![]);
    }

    #[test]
    fn repeated_business_rows_receive_stable_occurrence_identities() {
        let page = QccTablePage {
            module: "controlled_companies".to_owned(),
            module_title: "控制企业".to_owned(),
            headers: vec![
                "序号".to_owned(),
                "控制企业名称".to_owned(),
                "所属地区".to_owned(),
                "控制层级".to_owned(),
            ],
            rows: vec![
                vec![
                    "541".to_owned(),
                    "重复企业".to_owned(),
                    "上海市".to_owned(),
                    "二级".to_owned(),
                ],
                vec![
                    "542".to_owned(),
                    "重复企业".to_owned(),
                    "上海市".to_owned(),
                    "三级".to_owned(),
                ],
            ],
            public_total: 2,
            page_marker: "1/1".to_owned(),
            has_next: false,
            next_disabled: true,
        };
        let mut first = table_rows(CompanyModule::ControlledCompanies, &page).unwrap();
        let mut first_occurrences = HashMap::new();
        disambiguate_row_ids(&mut first, &mut first_occurrences);
        let mut second = table_rows(CompanyModule::ControlledCompanies, &page).unwrap();
        let mut second_occurrences = HashMap::new();
        disambiguate_row_ids(&mut second, &mut second_occurrences);

        assert_ne!(first[0].row_id, first[1].row_id);
        assert_eq!(first, second);
    }

    #[test]
    fn actual_controller_direct_fields_become_structured_rows() {
        let module = QccDirectModule {
            module_title: Some("实际控制人".to_owned()),
            state: QccDirectModuleState::Ready,
            fields: vec![
                field("controller.0.name", "实际控制人", "赵越"),
                field("controller.0.relatedCompaniesCount", "关联企业数", "19"),
                field(
                    "controller.0.directShareholdingRatio",
                    "直接持股比例",
                    "15.43%",
                ),
                field(
                    "controller.0.totalShareholdingRatio",
                    "总持股比例",
                    "29.2504%",
                ),
                field("controller.0.votingRightsRatio", "表决权比例", "47.85%"),
            ],
        };

        let result = direct_result_for(CompanyModule::ActualController, &module);

        assert_eq!(result.kind, ModuleResultKind::Ready);
        assert_eq!(
            result.rows,
            vec![ModuleRow {
                row_id: stable_row_id(
                    CompanyModule::ActualController,
                    &[
                        field("name", "实际控制人", "赵越"),
                        field("relatedCompaniesCount", "关联企业数", "19"),
                        field("directShareholdingRatio", "直接持股比例", "15.43%"),
                        field("totalShareholdingRatio", "总持股比例", "29.2504%"),
                        field("votingRightsRatio", "表决权比例", "47.85%"),
                    ],
                ),
                fields: vec![
                    field("name", "实际控制人", "赵越"),
                    field("relatedCompaniesCount", "关联企业数", "19"),
                    field("directShareholdingRatio", "直接持股比例", "15.43%"),
                    field("totalShareholdingRatio", "总持股比例", "29.2504%"),
                    field("votingRightsRatio", "表决权比例", "47.85%"),
                ],
            }],
        );
    }

    #[test]
    fn semantic_qcc_columns_use_stable_field_keys() {
        let page = QccTablePage {
            module: "key_personnel".to_owned(),
            module_title: "主要人员".to_owned(),
            headers: vec![
                "姓名".to_owned(),
                "身份标签".to_owned(),
                "关联企业数".to_owned(),
                "国籍/地区".to_owned(),
            ],
            rows: vec![vec![
                "赵越".to_owned(),
                "法定代表人".to_owned(),
                "17".to_owned(),
                "加拿大".to_owned(),
            ]],
            public_total: 1,
            page_marker: "1/1".to_owned(),
            has_next: false,
            next_disabled: true,
        };

        let rows = table_rows(CompanyModule::KeyPersonnel, &page).unwrap();

        assert_eq!(
            rows[0]
                .fields
                .iter()
                .map(|field| field.key.as_str())
                .collect::<Vec<_>>(),
            [
                "name",
                "identityTags",
                "relatedCompaniesCount",
                "nationalityOrRegion"
            ],
        );
    }

    fn field(key: &str, label: &str, value: &str) -> StructuredField {
        StructuredField {
            key: key.to_owned(),
            label: label.to_owned(),
            value: value.to_owned(),
        }
    }
}
