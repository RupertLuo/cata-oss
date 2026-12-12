use catalyst_desktop_core::application::ports::thread_skill_defaults_repository::{
    ThreadSkillDefaultsRepository, ThreadSkillDefaultsRepositoryError,
};
use catalyst_desktop_core::domain::placements::ThreadId;
use catalyst_desktop_core::domain::skills::AtomicSkillRef;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use catalyst_desktop_core::infrastructure::sqlite::thread_skill_defaults_repository::SqliteThreadSkillDefaultsRepository;

fn skill(id: &str, digest: char) -> AtomicSkillRef {
    AtomicSkillRef::new(id, "1.0.0", digest.to_string().repeat(64)).unwrap()
}

#[test]
fn exact_thread_defaults_replace_atomically_with_revision_and_deduplication() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    let repository = SqliteThreadSkillDefaultsRepository::new(database.connection());
    let thread_id = ThreadId::new("thread-defaults");

    let initial = repository.read(&thread_id).unwrap();
    assert_eq!(initial.revision, 0);
    assert!(initial.skills.is_empty());

    let saved = repository
        .replace(
            &thread_id,
            0,
            &[
                skill("research", 'a'),
                skill("research", 'a'),
                skill("valuation", 'b'),
            ],
            100,
        )
        .unwrap();
    assert_eq!(saved.revision, 1);
    assert_eq!(
        saved.skills,
        [skill("research", 'a'), skill("valuation", 'b')]
    );

    assert_eq!(
        repository.replace(&thread_id, 0, &[], 101).unwrap_err(),
        ThreadSkillDefaultsRepositoryError::StaleRevision {
            current_revision: 1
        }
    );
    assert_eq!(repository.read(&thread_id).unwrap(), saved);
}

#[test]
fn migrated_explicit_skills_are_read_as_revision_one_defaults() {
    let directory = tempfile::tempdir().unwrap();
    let database = WorkspaceDatabase::open(directory.path().join("workspace.sqlite3")).unwrap();
    database
        .connection()
        .execute(
            "INSERT INTO thread_explicit_skills(
            thread_id, ordinal, skill_id, skill_version, ciphertext_sha256, source
         ) VALUES ('migrated', 0, 'research', '1.0.0', ?1, 'aggregate-migration')",
            ['a'.to_string().repeat(64)],
        )
        .unwrap();
    database
        .connection()
        .execute(
            "INSERT INTO thread_explicit_skill_state(thread_id, revision, updated_at)
         VALUES ('migrated', 1, 100)",
            [],
        )
        .unwrap();

    let snapshot = SqliteThreadSkillDefaultsRepository::new(database.connection())
        .read(&ThreadId::new("migrated"))
        .unwrap();

    assert_eq!(snapshot.revision, 1);
    assert_eq!(snapshot.skills, [skill("research", 'a')]);
}
