use crate::transport::profile::RequestProfile;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use wreq::Client;

/// Most clients (and most resolved profiles) one owner keeps; the least recently used one is
/// dropped beyond that.
///
/// Proxies, browser profiles and local addresses are per-request options in wreq, so an owner
/// only needs another client for options that exist on the client builder alone (DNS, TLS
/// identity and trust, timeouts and pool limits). The bound is a safety net for callers that vary
/// those per request. Requests already running on an evicted client keep it alive (`wreq::Client`
/// is reference counted) and finish normally.
pub const MAX_CLIENTS_PER_OWNER: usize = 64;

struct Entry<T> {
    value: T,
    last_used: u64,
}

/// Clients grouped by owner (a JS client instance, or the implicit owner of top-level calls) and
/// keyed by their transport configuration, each owner bounded by an LRU capacity.
pub struct ClientCache<T> {
    owners: HashMap<u64, HashMap<String, Entry<T>>>,
    capacity_per_owner: usize,
    clock: u64,
}

impl<T: Clone> ClientCache<T> {
    pub fn new(capacity_per_owner: usize) -> Self {
        Self {
            owners: HashMap::new(),
            capacity_per_owner: capacity_per_owner.max(1),
            clock: 0,
        }
    }

    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    pub fn get(&mut self, owner: u64, key: &str) -> Option<T> {
        let now = self.tick();
        let entry = self.owners.get_mut(&owner)?.get_mut(key)?;

        entry.last_used = now;
        Some(entry.value.clone())
    }

    /// Stores `value` unless a concurrent builder got there first, and returns the stored value so
    /// that all callers share one client.
    pub fn insert(&mut self, owner: u64, key: String, value: T) -> T {
        let now = self.tick();
        let capacity = self.capacity_per_owner;
        let entries = self.owners.entry(owner).or_default();

        if let Some(entry) = entries.get_mut(&key) {
            entry.last_used = now;
            return entry.value.clone();
        }

        while entries.len() >= capacity {
            let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(key, _)| key.clone())
            else {
                break;
            };

            entries.remove(&oldest);
        }

        entries.insert(
            key,
            Entry {
                value: value.clone(),
                last_used: now,
            },
        );
        value
    }

    pub fn remove_owner(&mut self, owner: u64) -> bool {
        self.owners.remove(&owner).is_some()
    }
}

type Shared<T> = OnceLock<Mutex<ClientCache<T>>>;

static CLIENTS: Shared<Client> = OnceLock::new();
static PROFILES: Shared<RequestProfile> = OnceLock::new();

fn lock<T: Clone>(cache: &'static Shared<T>) -> std::sync::MutexGuard<'static, ClientCache<T>> {
    cache
        .get_or_init(|| Mutex::new(ClientCache::new(MAX_CLIENTS_PER_OWNER)))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

pub fn get_client(owner: u64, key: &str) -> Option<Client> {
    lock(&CLIENTS).get(owner, key)
}

pub fn insert_client(owner: u64, key: String, client: Client) -> Client {
    lock(&CLIENTS).insert(owner, key, client)
}

pub fn get_profile(owner: u64, key: &str) -> Option<RequestProfile> {
    lock(&PROFILES).get(owner, key)
}

pub fn insert_profile(owner: u64, key: String, profile: RequestProfile) -> RequestProfile {
    lock(&PROFILES).insert(owner, key, profile)
}

/// Releases everything an owner keeps: its clients and the profiles it resolved.
pub fn remove_clients(owner: u64) -> bool {
    let had_profiles = lock(&PROFILES).remove_owner(owner);

    lock(&CLIENTS).remove_owner(owner) || had_profiles
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_the_first_value_stored_for_a_key() {
        let mut cache = ClientCache::new(4);

        assert_eq!(cache.insert(1, "a".into(), 10), 10);
        assert_eq!(cache.insert(1, "a".into(), 11), 10);
        assert_eq!(cache.get(1, "a"), Some(10));
        assert_eq!(cache.get(2, "a"), None);
    }

    #[test]
    fn evicts_the_least_recently_used_key_per_owner() {
        let mut cache = ClientCache::new(2);

        cache.insert(1, "a".into(), 1);
        cache.insert(1, "b".into(), 2);
        assert_eq!(cache.get(1, "a"), Some(1));

        cache.insert(1, "c".into(), 3);

        assert_eq!(cache.get(1, "a"), Some(1));
        assert_eq!(cache.get(1, "b"), None);
        assert_eq!(cache.get(1, "c"), Some(3));
    }

    #[test]
    fn bounds_owners_independently() {
        let mut cache = ClientCache::new(1);

        cache.insert(1, "a".into(), 1);
        cache.insert(2, "a".into(), 2);
        cache.insert(2, "b".into(), 3);

        assert_eq!(cache.get(1, "a"), Some(1));
        assert_eq!(cache.get(2, "a"), None);
        assert_eq!(cache.get(2, "b"), Some(3));
    }

    #[test]
    fn removing_an_owner_releases_only_its_values() {
        let mut cache = ClientCache::new(4);

        cache.insert(1, "a".into(), 1);
        cache.insert(2, "a".into(), 2);

        assert!(cache.remove_owner(1));
        assert!(!cache.remove_owner(1));
        assert_eq!(cache.get(1, "a"), None);
        assert_eq!(cache.get(2, "a"), Some(2));
    }

    #[test]
    fn evicted_values_stay_usable_by_their_holders() {
        use std::sync::Arc;

        let mut cache = ClientCache::new(1);
        let held = cache.insert(1, "a".into(), Arc::new(7));

        cache.insert(1, "b".into(), Arc::new(8));

        assert_eq!(cache.get(1, "a"), None);
        assert_eq!(*held, 7);
        assert_eq!(Arc::strong_count(&held), 1);
    }
}
