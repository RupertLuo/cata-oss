use std::fmt;

use catalyst_private_skills::DevicePrivateKey;
use catalyst_private_skills::generate_device_keypair;
use secrecy::SecretString;

use crate::ClientError;
use crate::ProductSession;

#[derive(Clone)]
pub(crate) struct DeviceMaterial {
    pub private_key: SecretString,
    pub public_key: String,
}

impl DeviceMaterial {
    pub fn generate() -> Result<Self, ClientError> {
        let (private_key, public_key) =
            generate_device_keypair().map_err(|_| ClientError::invalid_session())?;
        Ok(Self {
            private_key: private_key.to_base64url(),
            public_key,
        })
    }

    pub fn from_session(session: &ProductSession) -> Result<Self, ClientError> {
        let private_key = DevicePrivateKey::from_base64url(session.device_private_key())
            .map_err(|_| ClientError::invalid_session())?;
        if private_key
            .public_key()
            .map_err(|_| ClientError::invalid_session())?
            != session.device_public_key()
        {
            return Err(ClientError::invalid_session());
        }
        Ok(Self {
            private_key: session.device_private_key().clone(),
            public_key: session.device_public_key().to_string(),
        })
    }
}

impl fmt::Debug for DeviceMaterial {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DeviceMaterial")
            .field("private_key", &"[REDACTED]")
            .field("public_key", &self.public_key)
            .finish()
    }
}
