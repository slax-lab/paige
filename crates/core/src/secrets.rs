//! Keys, tokens and passwords of one library. They never go into a record or a log.
//! They stay on this device, except the API keys and the speech keys that the user shares. See `ai::shared`.
//!
//! The values are in the key store of the system. Without a key store they are in a file that only the
//! current user can read. The same file lists the names of all values.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::{App, AppState, Error, Result};

/// The value of a name in the file. `None` means that the key store has the value.
type Names = BTreeMap<String, Option<String>>;

/// Two writers of one file would lose a value.
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone)]
pub struct Secrets {
    directory: PathBuf,
    library: String,
    key_store: bool,
}

impl App {
    /// The secrets of the library that is open.
    pub fn secrets(&self) -> Result<Secrets> {
        match self.state() {
            AppState::Open { library_id, .. } => Ok(Secrets {
                directory: self.library_directory()?,
                library: library_id,
                key_store: self.config().key_store,
            }),
            AppState::Closed => Err(Error::new("closed", "the library is not open")),
        }
    }
}

impl Secrets {
    pub async fn get(&self, name: &str) -> Result<Option<String>> {
        let name = name.to_string();
        self.run(move |secrets| match secrets.read()?.remove(&name) {
            Some(None) => key_store::get(&secrets.entry(&name)),
            Some(value) => Ok(value),
            None => Ok(None),
        })
        .await
    }

    pub async fn set(&self, name: &str, value: &str) -> Result<()> {
        let (name, value) = (name.to_string(), value.to_string());
        self.run(move |secrets| secrets.set_with(name, value, key_store::set))
            .await
    }

    fn set_with(&self, name: String, value: String, set: impl FnOnce(&str, &str) -> bool) -> Result<()> {
        let mut names = self.read()?;
        let stored = self.key_store && set(&self.entry(&name), &value);
        // A replacement in the system key store leaves the index unchanged.
        if stored && names.get(&name) == Some(&None) {
            return Ok(());
        }
        names.insert(name, (!stored).then_some(value));
        self.write(&names)
    }

    /// The names of all secrets, in alphabetical order.
    pub async fn names(&self) -> Result<Vec<String>> {
        self.run(|secrets| {
            let mut names: Vec<String> = secrets.read()?.into_keys().collect();
            names.sort_unstable();
            Ok(names)
        })
        .await
    }

    pub async fn delete(&self, name: &str) -> Result<()> {
        let name = name.to_string();
        self.run(move |secrets| secrets.delete_with(name, key_store::delete))
            .await
    }

    fn delete_with(&self, name: String, delete: impl FnOnce(&str) -> Result<()>) -> Result<()> {
        let mut names = self.read()?;
        let Some(value) = names.remove(&name) else {
            return Ok(());
        };
        // Remove the index entry first. A file error must not delete the key.
        self.write(&names)?;
        if value.is_none()
            && let Err(error) = delete(&self.entry(&name))
        {
            names.insert(name, None);
            self.write(&names)?;
            return Err(error);
        }
        Ok(())
    }

    /// The key store can wait for the user, so the work is not in an async thread.
    async fn run<T: Send + 'static>(&self, work: impl FnOnce(&Self) -> Result<T> + Send + 'static) -> Result<T> {
        let secrets = self.clone();
        tokio::task::spawn_blocking(move || {
            let _lock = LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            work(&secrets)
        })
        .await
        .map_err(|_| Error::new("storage", "the work on the secrets stopped"))?
    }

    fn entry(&self, name: &str) -> String {
        format!("{}/{name}", self.library)
    }

    fn read(&self) -> Result<Names> {
        match fs::read(self.directory.join("secrets.json")) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| Error::new("storage", "the file of the secrets is damaged"))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Names::new()),
            Err(error) => Err(error.into()),
        }
    }

    /// Writes a new file and then replaces the old one, so a crash does not lose the old values.
    fn write(&self, names: &Names) -> Result<()> {
        fs::create_dir_all(&self.directory)?;
        let new = self.directory.join("secrets.json.new");
        match fs::remove_file(&new) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&new)?;
        file.write_all(&serde_json::to_vec(names)?)?;
        file.sync_all()?;
        fs::rename(new, self.directory.join("secrets.json"))?;
        Ok(())
    }
}

#[cfg(not(target_os = "android"))]
mod key_store {
    #[cfg(not(target_os = "ios"))]
    use keyring::{Entry, Error as StoreError};
    #[cfg(target_os = "ios")]
    use keyring_core::{Entry, Error as StoreError};

    use crate::{Error, Result};

    fn entry(name: &str) -> std::result::Result<Entry, StoreError> {
        #[cfg(target_os = "ios")]
        if keyring_core::get_default_store().is_none() {
            keyring_core::set_default_store(apple_native_keyring_store::protected::Store::new()?);
        }
        Entry::new("Paige", name)
    }

    /// Does not include the text of the error, because it can contain the value.
    fn failed<T>(_: StoreError) -> Result<T> {
        Err(Error::new("keyStore", "the key store of the system did not answer"))
    }

    pub fn get(name: &str) -> Result<Option<String>> {
        match entry(name).and_then(|entry| entry.get_password()) {
            Ok(value) => Ok(Some(value)),
            Err(StoreError::NoEntry) => Ok(None),
            Err(error) => failed(error),
        }
    }

    /// Returns `false` if the system has no key store that works.
    pub fn set(name: &str, value: &str) -> bool {
        entry(name).and_then(|entry| entry.set_password(value)).is_ok()
    }

    pub fn delete(name: &str) -> Result<()> {
        match entry(name).and_then(|entry| entry.delete_credential()) {
            Ok(()) | Err(StoreError::NoEntry) => Ok(()),
            Err(error) => failed(error),
        }
    }
}

/// debt: Android keeps the secrets in the private directory of the app, where other apps cannot read them.
/// `android-native-keyring-store` encrypts them too, but it needs the Java context from the app shell.
#[cfg(target_os = "android")]
mod key_store {
    use crate::Result;

    pub fn get(_name: &str) -> Result<Option<String>> {
        Ok(None)
    }

    pub fn set(_name: &str, _value: &str) -> bool {
        false
    }

    pub fn delete(_name: &str) -> Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secrets(directory: &std::path::Path, library: &str) -> Secrets {
        Secrets {
            directory: directory.join(library),
            library: library.into(),
            key_store: false,
        }
    }

    #[tokio::test]
    async fn keeps_replaces_and_deletes_a_value() {
        let dir = tempfile::tempdir().unwrap();
        let a = secrets(dir.path(), "a");
        assert_eq!(a.get("token").await.unwrap(), None);
        a.set("token", "one").await.unwrap();
        a.set("token", "two").await.unwrap();
        assert_eq!(a.get("token").await.unwrap().as_deref(), Some("two"));
        a.delete("token").await.unwrap();
        a.delete("token").await.unwrap();
        assert_eq!(a.get("token").await.unwrap(), None);
    }

    #[test]
    fn an_unwritable_index_does_not_misreport_a_system_key_change() {
        let dir = tempfile::tempdir().unwrap();
        let mut a = secrets(dir.path(), "a");
        a.key_store = true;
        let name = "voice.elevenlabs";
        a.write(&Names::from([(name.into(), None)])).unwrap();
        fs::create_dir(a.directory.join("secrets.json.new")).unwrap();
        // Stand in for the system key store. Do not touch a real key.
        let mut key = Some("old-example".to_owned());
        let replaced = a.set_with(name.into(), "new-example".into(), |_, value| {
            key = Some(value.to_owned());
            true
        });
        assert_eq!(key.as_deref(), Some("new-example"));
        assert!(replaced.is_ok());
        let deleted = a.delete_with(name.into(), |_| {
            key = None;
            Ok(())
        });
        assert!(deleted.is_err());
        assert_eq!(key.as_deref(), Some("new-example"));
        assert_eq!(a.read().unwrap().get(name), Some(&None));

        fs::remove_dir(a.directory.join("secrets.json.new")).unwrap();
        let denied = a.delete_with(name.into(), |_| Err(Error::new("keyStore", "test denial")));
        assert_eq!(denied.unwrap_err().code, "keyStore");
        assert_eq!(a.read().unwrap().get(name), Some(&None));
    }

    #[tokio::test]
    async fn libraries_do_not_share_values() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (secrets(dir.path(), "a"), secrets(dir.path(), "b"));
        a.set("token", "one").await.unwrap();
        assert_eq!(b.get("token").await.unwrap(), None);
        b.set("token", "two").await.unwrap();
        a.delete("token").await.unwrap();
        assert_eq!(a.get("token").await.unwrap(), None);
        assert_eq!(b.get("token").await.unwrap().as_deref(), Some("two"));
    }

    #[tokio::test]
    async fn writes_at_the_same_time_keep_all_values() {
        let dir = tempfile::tempdir().unwrap();
        let a = secrets(dir.path(), "a");
        let writes: Vec<_> = (0..20)
            .map(|index| {
                let a = a.clone();
                tokio::spawn(async move { a.set(&format!("name{index}"), "x").await })
            })
            .collect();
        for write in writes {
            write.await.unwrap().unwrap();
        }
        assert_eq!(a.read().unwrap().len(), 20);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_the_owner_can_read_the_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let a = secrets(dir.path(), "a");
        a.set("token", "one").await.unwrap();
        a.set("other", "two").await.unwrap();
        let mode = fs::metadata(dir.path().join("a/secrets.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[tokio::test]
    async fn a_damaged_file_is_an_error_and_stays() {
        let dir = tempfile::tempdir().unwrap();
        let a = secrets(dir.path(), "a");
        fs::create_dir_all(&a.directory).unwrap();
        fs::write(a.directory.join("secrets.json"), "{").unwrap();
        assert_eq!(a.set("token", "one").await.unwrap_err().code, "storage");
        assert_eq!(fs::read_to_string(a.directory.join("secrets.json")).unwrap(), "{");
    }

    /// Writes to the real key store of this computer. Run it by hand:
    /// `cargo test -p paige-core -- --ignored key_store`
    #[tokio::test]
    #[ignore]
    async fn uses_the_key_store_of_the_system() {
        let dir = tempfile::tempdir().unwrap();
        let mut a = secrets(dir.path(), "paige-test");
        a.key_store = true;
        a.set("token", "one").await.unwrap();
        assert!(
            !fs::read_to_string(a.directory.join("secrets.json"))
                .unwrap()
                .contains("one")
        );
        assert_eq!(a.get("token").await.unwrap().as_deref(), Some("one"));
        a.delete("token").await.unwrap();
        assert_eq!(a.get("token").await.unwrap(), None);
    }
}
