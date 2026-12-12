pub(crate) enum ParsedPrivateHandle<'a> {
    Stable(&'a str),
    Legacy,
    Invalid,
}

pub(crate) fn stable_package_id(skill_id: &str) -> String {
    format!("private/{skill_id}")
}

pub(crate) fn parse_private_handle(value: &str) -> ParsedPrivateHandle<'_> {
    let parts = value.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        ["private", skill_id] if valid_skill_id(skill_id) => ParsedPrivateHandle::Stable(skill_id),
        ["private", turn, skill_id, version]
            if !turn.is_empty() && !skill_id.is_empty() && !version.is_empty() =>
        {
            ParsedPrivateHandle::Legacy
        }
        _ => ParsedPrivateHandle::Invalid,
    }
}

fn valid_skill_id(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}
