use crate::credential_resolver::PrivateCredentialStatus;
use codex_tui::CredentialStatus;

pub(crate) fn credential_status(status: PrivateCredentialStatus) -> CredentialStatus {
    match status {
        PrivateCredentialStatus::EnvironmentOverride => CredentialStatus::EnvironmentOverride,
        PrivateCredentialStatus::Managed | PrivateCredentialStatus::Verified => {
            CredentialStatus::Verified
        }
        PrivateCredentialStatus::Unverified => CredentialStatus::Unverified,
        PrivateCredentialStatus::Missing => CredentialStatus::Missing,
    }
}
