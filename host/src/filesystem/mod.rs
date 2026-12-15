pub mod edit;
pub mod index;
pub mod read;
pub mod safe_path;
pub mod suggest;

use sha2::{Digest, Sha256};

pub fn compute_sha256_prefixed(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("sha256:{}", hex::encode(hasher.finalize()))
}
