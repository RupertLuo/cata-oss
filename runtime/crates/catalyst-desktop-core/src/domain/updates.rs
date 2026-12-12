#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingDesktopRelease {
    pub release_id: String,
    pub version: String,
    pub mandatory: bool,
    pub previous_installer_sha512: String,
}

impl PendingDesktopRelease {
    pub fn validate(&self) -> bool {
        !self.release_id.trim().is_empty()
            && !self.version.trim().is_empty()
            && self.previous_installer_sha512.len() == 128
            && self
                .previous_installer_sha512
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
    }
}
