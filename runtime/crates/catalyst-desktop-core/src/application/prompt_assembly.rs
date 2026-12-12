use std::fmt;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PromptProvenance {
    User,
    Context,
    PrivateSkill,
    QuickStart,
}

#[derive(Clone, Eq, PartialEq)]
pub struct PromptBlock {
    provenance: PromptProvenance,
    content: String,
}

impl PromptBlock {
    pub fn new(provenance: PromptProvenance, content: impl Into<String>) -> Self {
        Self {
            provenance,
            content: content.into(),
        }
    }

    pub fn provenance(&self) -> PromptProvenance {
        self.provenance
    }

    pub fn expose_for_gateway(&self) -> &str {
        &self.content
    }

    pub(crate) fn content(&self) -> &str {
        &self.content
    }
}

impl fmt::Debug for PromptBlock {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PromptBlock")
            .field("provenance", &self.provenance)
            .field("content", &"[REDACTED]")
            .finish()
    }
}

pub(crate) fn assemble(blocks: &[PromptBlock]) -> String {
    blocks
        .iter()
        .map(PromptBlock::content)
        .filter(|content| !content.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}
