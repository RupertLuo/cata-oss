// Boundary: PPT Pro domain primitives. This crate owns local presentation templates and intake
// preparation; it does not own conversations, model selection, or Skill Registry state.

mod frame_pack;
mod ingest;
mod model;
mod prompt;
mod store;

pub use frame_pack::{
    FRAME_PACK_COMPILER_VERSION, FRAME_PACK_MANIFEST, FRAME_PACK_SCHEMA, ValidatedFramePack,
    validate_frame_pack,
};
pub use ingest::{
    MAX_OOXML_COMPRESSION_RATIO, MAX_OOXML_ENTRIES, MAX_OOXML_ENTRY_BYTES, MAX_OOXML_TOTAL_BYTES,
    MaterializedFramePackIdentity, MaterializedInput, MaterializedInputRole,
    MaterializedTemplateIdentity, OOXML_PRECHECK_VERSION, PptMaterializationContext,
    PptMaterializationPlacement, PptProInputSources, SmartDesignSurface, TemplateSelection,
    materialize_inputs, materialize_inputs_for_owner, preflight_powerpoint_bytes, prepare_template_snapshot,
};
pub use model::{
    PptProError, TemplateCompilationAttempt, TemplateCompilationFailureReason,
    TemplateCompilationStage, TemplateKind, TemplateRecord, TemplateRole, TemplateStatus,
};
pub use prompt::{
    MAX_PPT_PRO_FILE_BYTES, MAX_PPT_PRO_INTAKE_BYTES, MAX_PPT_PRO_REFERENCES, PptProFocus,
    PptProPagePlan, PptProPageRange, PptProScenario, PptProStartInput, PptProValidationError,
    ResolvedPptProFile, ValidatedPptProIntake, validate_resolved_intake_files,
};
pub use store::{
    ImportLease, ImportedFile, LegacyBackfillOutcome, MaterializedImportLease, PptConversationJob,
    PptOwnerContext, PptProStore, StoredTemplate, TEMPLATE_COMPILATION_LEASE_SECONDS,
};
