pub mod policy;
pub mod validator;

pub const POLICY_ID: &str = "deepseek-responses";
pub const API_BASE_URL: &str = "https://api.deepseek.com";
pub const MAX_REQUEST_BODY_BYTES: usize = 48 * 1024 * 1024;
