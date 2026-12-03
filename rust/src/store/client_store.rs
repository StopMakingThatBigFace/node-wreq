use std::collections::HashMap;
use std::sync::{Arc, OnceLock, RwLock};
use wreq::header::HeaderMap;
use wreq::Client;

/// A native client together with the default headers of the profile it was built with.
///
/// The headers are kept next to the client because the profile of a request is resolved again on
/// every call: in the random modes that yields a different browser each time, while the cached
/// client keeps the TLS and HTTP/2 fingerprint of the first one.
#[derive(Clone)]
pub struct StoredClient {
    pub client: Client,
    pub profile_headers: Arc<HeaderMap>,
}

type ClientVariants = HashMap<String, StoredClient>;

static CLIENTS: OnceLock<RwLock<HashMap<u64, ClientVariants>>> = OnceLock::new();

fn clients() -> &'static RwLock<HashMap<u64, ClientVariants>> {
    CLIENTS.get_or_init(|| RwLock::new(HashMap::new()))
}

pub fn get_client(owner: u64, key: &str) -> Option<StoredClient> {
    clients()
        .read()
        .unwrap_or_else(|error| error.into_inner())
        .get(&owner)
        .and_then(|variants| variants.get(key))
        .cloned()
}

pub fn insert_client(owner: u64, key: String, client: StoredClient) -> StoredClient {
    let mut clients = clients().write().unwrap_or_else(|error| error.into_inner());
    let variants = clients.entry(owner).or_default();

    variants.entry(key).or_insert(client).clone()
}

pub fn remove_clients(owner: u64) -> bool {
    clients()
        .write()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&owner)
        .is_some()
}
