use super::ports::*;
use catalyst_desktop_core::application::ports::thread_skill_defaults_repository::{
    ThreadSkillDefaultsRepository, ThreadSkillDefaultsRepositoryError, ThreadSkillDefaultsSnapshot,
};
use catalyst_desktop_core::domain::capabilities::{PackageCatalog, PackageKind};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::skills::AtomicSkillRef;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub(crate) struct DefaultSkillRelease {
    atomic: AtomicSkillRef,
    identity: SkillReleaseIdentity,
}
pub(crate) type DefaultSkillCatalog = Result<BTreeMap<(String, String), DefaultSkillRelease>, ()>;
pub(crate) fn default_skill_catalog(
    catalog: &PackageCatalog,
    releases: Vec<PublicSkillRelease>,
) -> DefaultSkillCatalog {
    let mut defaults = BTreeMap::new();
    for release in releases {
        if !matches!(catalog.get(&release.identity.skill_id), Some(package) if package.kind == PackageKind::Skill)
        {
            continue;
        }
        let identity = release.identity;
        let atomic = AtomicSkillRef::new(
            &identity.skill_id,
            &identity.version,
            &identity.ciphertext_sha256,
        )
        .map_err(|_| ())?;
        defaults.insert(
            (identity.skill_id.clone(), identity.version.clone()),
            DefaultSkillRelease { atomic, identity },
        );
    }
    Ok(defaults)
}
pub(crate) struct SkillDefaultsService {
    repository: Arc<dyn ThreadSkillDefaultsRepository + Send + Sync>,
    releases: DefaultSkillCatalog,
    access: Option<Arc<dyn SkillReleaseAccess>>,
}
#[derive(Debug)]
pub(crate) enum SkillDefaultsError {
    Catalog,
    Authorization,
    Repository(ThreadSkillDefaultsRepositoryError),
}
impl SkillDefaultsService {
    pub(crate) fn new(
        repository: Arc<dyn ThreadSkillDefaultsRepository + Send + Sync>,
        releases: DefaultSkillCatalog,
        access: Option<Arc<dyn SkillReleaseAccess>>,
    ) -> Self {
        Self {
            repository,
            releases,
            access,
        }
    }
    pub(crate) fn read(
        &self,
        thread_id: String,
    ) -> Result<ThreadSkillDefaultsSnapshot, SkillDefaultsError> {
        let mut snapshot = self
            .repository
            .read(&ThreadId::new(thread_id))
            .map_err(SkillDefaultsError::Repository)?;
        if let Ok(releases) = self.releases.as_ref() {
            snapshot.skills = reconcile_stored_defaults(snapshot.skills, releases);
        }
        Ok(snapshot)
    }
    pub(crate) async fn update(
        &self,
        thread_id: String,
        expected_revision: i64,
        requested: Vec<SkillReference>,
    ) -> Result<ThreadSkillDefaultsSnapshot, SkillDefaultsError> {
        let releases = self
            .releases
            .as_ref()
            .map_err(|_| SkillDefaultsError::Catalog)?;
        let selected = requested
            .iter()
            .map(|skill| {
                resolve_default_release(releases, &skill.id, &skill.version)
                    .cloned()
                    .ok_or(SkillDefaultsError::Catalog)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let identities = selected
            .iter()
            .map(|release| release.identity.clone())
            .collect::<Vec<_>>();
        if !identities.is_empty() {
            let access = self.access.as_ref().ok_or(SkillDefaultsError::Catalog)?;
            access.ensure_session().await;
            access
                .prewarm(&identities)
                .await
                .map_err(|_| SkillDefaultsError::Authorization)?;
        }
        let skills = selected
            .into_iter()
            .map(|release| release.atomic)
            .collect::<Vec<_>>();
        // Authorization completes before the repository acquires its write scope/revision check.
        let updated_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        self.repository
            .replace(
                &ThreadId::new(thread_id),
                expected_revision,
                &skills,
                updated_at,
            )
            .map_err(SkillDefaultsError::Repository)
    }
}

fn resolve_default_release<'a>(
    releases: &'a BTreeMap<(String, String), DefaultSkillRelease>,
    skill_id: &str,
    version: &str,
) -> Option<&'a DefaultSkillRelease> {
    releases
        .get(&(skill_id.to_string(), version.to_string()))
        .or_else(|| {
            releases
                .iter()
                .find(|((id, _), _)| id == skill_id)
                .map(|(_, release)| release)
        })
}

fn reconcile_stored_defaults(
    skills: Vec<AtomicSkillRef>,
    releases: &BTreeMap<(String, String), DefaultSkillRelease>,
) -> Vec<AtomicSkillRef> {
    let mut reconciled = Vec::new();
    let mut seen_ids = BTreeSet::new();
    for skill in skills {
        let Some(release) = resolve_default_release(releases, &skill.skill_id, &skill.version)
        else {
            continue;
        };
        if seen_ids.insert(release.atomic.skill_id.clone()) {
            reconciled.push(release.atomic.clone());
        }
    }
    reconciled
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    struct Repository {
        log: Arc<Mutex<Vec<&'static str>>>,
        stored: Vec<AtomicSkillRef>,
    }
    impl ThreadSkillDefaultsRepository for Repository {
        fn read(
            &self,
            thread_id: &ThreadId,
        ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError> {
            Ok(ThreadSkillDefaultsSnapshot {
                thread_id: thread_id.clone(),
                revision: 1,
                skills: self.stored.clone(),
            })
        }
        fn replace(
            &self,
            thread_id: &ThreadId,
            expected_revision: i64,
            skills: &[AtomicSkillRef],
            _: i64,
        ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError> {
            self.log.lock().unwrap().push("write");
            if expected_revision != 0 {
                return Err(ThreadSkillDefaultsRepositoryError::StaleRevision {
                    current_revision: 0,
                });
            }
            Ok(ThreadSkillDefaultsSnapshot {
                thread_id: thread_id.clone(),
                revision: 1,
                skills: skills.to_vec(),
            })
        }
    }
    struct Access {
        log: Arc<Mutex<Vec<&'static str>>>,
        fail: bool,
    }
    impl SkillReleaseAccess for Access {
        fn ensure_session(&self) -> SkillFuture<'_, ()> {
            Box::pin(async {
                self.log.lock().unwrap().push("ensure");
            })
        }
        fn releases(&self) -> Vec<PublicSkillRelease> {
            unreachable!()
        }
        fn prewarm<'a>(&'a self, _: &'a [SkillReleaseIdentity]) -> SkillFuture<'a, Result<(), ()>> {
            Box::pin(async {
                self.log.lock().unwrap().push("prewarm");
                if self.fail { Err(()) } else { Ok(()) }
            })
        }
    }
    fn fixture(fail: bool) -> (SkillDefaultsService, Arc<Mutex<Vec<&'static str>>>) {
        let log = Arc::new(Mutex::new(vec![]));
        let identity = SkillReleaseIdentity {
            skill_id: "alpha".into(),
            version: "1".into(),
            ciphertext_sha256: "a".repeat(64),
        };
        let atomic = AtomicSkillRef::new(
            &identity.skill_id,
            &identity.version,
            &identity.ciphertext_sha256,
        )
        .unwrap();
        let releases = Ok(BTreeMap::from([(
            ("alpha".into(), "1".into()),
            DefaultSkillRelease { atomic, identity },
        )]));
        (
            SkillDefaultsService::new(
                Arc::new(Repository {
                    log: Arc::clone(&log),
                    stored: vec![],
                }),
                releases,
                Some(Arc::new(Access {
                    log: Arc::clone(&log),
                    fail,
                })),
            ),
            log,
        )
    }
    fn selected() -> Vec<SkillReference> {
        vec![SkillReference {
            id: "alpha".into(),
            version: "1".into(),
        }]
    }
    #[tokio::test]
    async fn missing_release_is_rejected_before_authorization_and_storage() {
        let (service, log) = fixture(false);
        assert!(matches!(
            service
                .update(
                    "thread".into(),
                    0,
                    vec![SkillReference {
                        id: "absent".into(),
                        version: "1".into()
                    }]
                )
                .await,
            Err(SkillDefaultsError::Catalog)
        ));
        assert!(log.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn failed_authorization_never_writes_defaults() {
        let (service, log) = fixture(true);
        assert!(matches!(
            service.update("thread".into(), 0, selected()).await,
            Err(SkillDefaultsError::Authorization)
        ));
        assert_eq!(*log.lock().unwrap(), ["ensure", "prewarm"]);
    }
    #[tokio::test]
    async fn empty_selection_can_clear_defaults_without_authorization() {
        let (service, log) = fixture(true);
        let result = service.update("thread".into(), 0, vec![]).await.unwrap();
        assert!(result.skills.is_empty());
        assert_eq!(*log.lock().unwrap(), ["write"]);
    }
    #[tokio::test]
    async fn revision_conflict_is_checked_after_successful_authorization() {
        let (service, log) = fixture(false);
        assert!(matches!(
            service.update("thread".into(), 9, selected()).await,
            Err(SkillDefaultsError::Repository(
                ThreadSkillDefaultsRepositoryError::StaleRevision {
                    current_revision: 0
                }
            ))
        ));
        assert_eq!(*log.lock().unwrap(), ["ensure", "prewarm", "write"]);
    }
    #[test]
    fn read_reconciles_legacy_versions_and_drops_retired_skills() {
        let log = Arc::new(Mutex::new(vec![]));
        let digest = "b".repeat(64);
        let identity = SkillReleaseIdentity {
            skill_id: "alpha".into(),
            version: "1.0.5".into(),
            ciphertext_sha256: digest.clone(),
        };
        let atomic = AtomicSkillRef::new(&identity.skill_id, &identity.version, &digest).unwrap();
        let releases = Ok(BTreeMap::from([(
            ("alpha".into(), "1.0.5".into()),
            DefaultSkillRelease {
                atomic: atomic.clone(),
                identity,
            },
        )]));
        let old_digest = "c".repeat(64);
        let service = SkillDefaultsService::new(
            Arc::new(Repository {
                log,
                stored: vec![
                    AtomicSkillRef::new("alpha", "1.0.4+release.17", &old_digest).unwrap(),
                    AtomicSkillRef::new("retired-skill", "0.3.5", &old_digest).unwrap(),
                ],
            }),
            releases,
            None,
        );

        let snapshot = service.read("thread".into()).unwrap();
        assert_eq!(snapshot.skills, vec![atomic]);
    }
    #[tokio::test]
    async fn update_reconciles_stale_version_for_known_skill() {
        let (service, log) = fixture(false);
        let result = service
            .update(
                "thread".into(),
                0,
                vec![SkillReference {
                    id: "alpha".into(),
                    version: "0.9.0+release.12".into(),
                }],
            )
            .await
            .unwrap();
        assert_eq!(result.skills.len(), 1);
        assert_eq!(result.skills[0].version, "1");
        assert_eq!(*log.lock().unwrap(), ["ensure", "prewarm", "write"]);
    }
}
