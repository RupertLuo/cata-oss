use futures_util::future::BoxFuture;
use serde::Deserialize;

use crate::{AccountSnapshot, ApiCommandError, ProductState};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum MockProductAccountState {
    SignedOut,
    ActiveA,
    ActiveB,
    Expired,
    Revoked,
    Switching,
    Degraded,
    ServiceRecovery,
}

pub trait MockProductAccountControlPort: Send + Sync {
    fn transition(
        &self,
        state: MockProductAccountState,
    ) -> BoxFuture<'_, Result<MockProductAccountTransition, ApiCommandError>>;
}

pub struct MockProductAccountTransition {
    account: AccountSnapshot,
    state: ProductState,
}

impl MockProductAccountTransition {
    pub fn new(account: AccountSnapshot, state: ProductState) -> Self {
        Self { account, state }
    }

    pub(crate) fn apply(self, state: &crate::ApiState) {
        state.apply_account(self.account);
        if self.state == ProductState::Degraded {
            state.apply_product_state(ProductState::Degraded);
        }
    }
}
