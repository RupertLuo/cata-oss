//! Concrete adapters for application capability ports.
pub(crate) mod account;
pub(crate) mod artifacts;
pub(crate) mod codex;
pub(crate) mod filesystem;
pub(crate) mod migration;
pub(crate) mod quickstarts;
pub(crate) mod skills;
pub(crate) mod sqlite;
#[cfg(test)]
mod turn_submission_tests;
pub(crate) mod updates;
pub(crate) mod usage;
