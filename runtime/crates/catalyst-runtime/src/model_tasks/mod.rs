//! Auxiliary model use cases and their explicit native, protocol and HTTP adapters.
pub mod background_usage;
mod codex_title_adapter;
mod responses_gateway;
pub mod schedule_parsing_service;
mod schedule_protocol_adapter;
pub mod schedule_types;
pub mod title_generation_service;

#[cfg(test)]
mod tests;

pub mod structured_analysis;
pub mod siliconflow;
