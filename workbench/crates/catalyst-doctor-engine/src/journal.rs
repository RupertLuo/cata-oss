use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    io::{self, BufRead, BufReader, BufWriter, Write},
    path::Path,
};

use thiserror::Error;

use crate::{ContractError, StartupStage, StartupStageEvent};

const MAX_RECORD_BYTES: usize = 4_096;

pub struct JournalWriter {
    writer: BufWriter<File>,
    startup_session_id: Option<String>,
    last_sequences: HashMap<String, u64>,
}

impl JournalWriter {
    pub fn create(path: &Path) -> Result<Self, JournalError> {
        let file = OpenOptions::new().write(true).create_new(true).open(path)?;
        Ok(Self {
            writer: BufWriter::new(file),
            startup_session_id: None,
            last_sequences: HashMap::new(),
        })
    }

    pub fn append(&mut self, event: &StartupStageEvent) -> Result<(), JournalError> {
        event.validate()?;
        validate_session(self.startup_session_id.as_deref(), event)?;
        validate_sequence(&self.last_sequences, event)?;
        let encoded = serde_json::to_vec(event).map_err(|_| JournalError::InvalidRecord)?;
        if encoded.len() > MAX_RECORD_BYTES {
            return Err(JournalError::RecordTooLarge);
        }
        self.writer.write_all(&encoded)?;
        self.writer.write_all(b"\n")?;
        self.writer.flush()?;
        if self.startup_session_id.is_none() {
            self.startup_session_id = Some(event.startup_session_id.clone());
        }
        self.last_sequences
            .insert(event.process_instance_id.clone(), event.sequence);
        Ok(())
    }
}

pub fn read_journal(
    path: &Path,
    maximum_total_bytes: u64,
) -> Result<Vec<StartupStageEvent>, JournalError> {
    if path.metadata()?.len() > maximum_total_bytes {
        return Err(JournalError::JournalTooLarge);
    }
    let mut reader = BufReader::new(File::open(path)?);
    let mut events = Vec::new();
    let mut startup_session_id = None;
    let mut last_sequences = HashMap::new();
    loop {
        let mut record = Vec::new();
        let read = reader.read_until(b'\n', &mut record)?;
        if read == 0 {
            break;
        }
        if !record.ends_with(b"\n") {
            return Err(JournalError::InvalidRecord);
        }
        record.pop();
        if record.len() > MAX_RECORD_BYTES {
            return Err(JournalError::RecordTooLarge);
        }
        if record.is_empty() {
            return Err(JournalError::InvalidRecord);
        }
        let event: StartupStageEvent =
            serde_json::from_slice(&record).map_err(|_| JournalError::InvalidRecord)?;
        event.validate()?;
        validate_session(startup_session_id.as_deref(), &event)?;
        validate_sequence(&last_sequences, &event)?;
        if startup_session_id.is_none() {
            startup_session_id = Some(event.startup_session_id.clone());
        }
        last_sequences.insert(event.process_instance_id.clone(), event.sequence);
        events.push(event);
    }
    Ok(events)
}

fn validate_session(
    startup_session_id: Option<&str>,
    event: &StartupStageEvent,
) -> Result<(), JournalError> {
    if startup_session_id.is_some_and(|session| session != event.startup_session_id) {
        return Err(JournalError::SessionMismatch);
    }
    Ok(())
}

fn validate_sequence(
    last_sequences: &HashMap<String, u64>,
    event: &StartupStageEvent,
) -> Result<(), JournalError> {
    if last_sequences
        .get(&event.process_instance_id)
        .is_some_and(|previous| event.sequence <= *previous)
    {
        return Err(JournalError::InvalidSequence);
    }
    Ok(())
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JournalSummary {
    pub completed: bool,
    pub last_confirmed_stage: Option<StartupStage>,
    pub failure_code: Option<String>,
}

pub fn summarize_journal(events: &[StartupStageEvent]) -> JournalSummary {
    JournalSummary {
        completed: events
            .iter()
            .any(|event| event.stage == StartupStage::StartupCompleted),
        last_confirmed_stage: events.last().map(|event| event.stage),
        failure_code: None,
    }
}

#[derive(Debug, Error)]
pub enum JournalError {
    #[error("diagnostic journal I/O failed")]
    Io(#[from] io::Error),
    #[error("diagnostic journal contract failed")]
    Contract(#[from] ContractError),
    #[error("diagnostic journal record is too large")]
    RecordTooLarge,
    #[error("diagnostic journal is too large")]
    JournalTooLarge,
    #[error("diagnostic journal record is invalid")]
    InvalidRecord,
    #[error("diagnostic journal sequence is invalid")]
    InvalidSequence,
    #[error("diagnostic journal session changed")]
    SessionMismatch,
}
