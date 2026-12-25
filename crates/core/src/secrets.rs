//! Keys, tokens and passwords of one account. They stay on this device, and they never go into a log.
//!
//! The values are in the key store of the system. Without a key store they are in a file that only the
//! current user can read. The same file lists the names of all values, so `clear` can find them.

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::{AccountState, App, Error, Result};

/// The value of a name in the file. `None` means that the key store has the value.
type Names = BTreeMap<String, Option<String>>;

/// Two writers of one file would lose a value.
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone)]
pub struct Secrets {
    directory: PathBuf,
    account: String,
    key_store: bool,
}

impl App {
    /// The secrets of the account that is open.
    pub fn secrets(&self) -> Result<Secrets> {
        match self.account() {
            AccountState::SignedIn { account_id, .. } => Ok(self.secrets_of(&account_id)),
            AccountState::SignedOut => Err(Error::new("signedOut", "no account is open")),
        }
    }

    /// The secrets of an account that is not open yet, for example during the sign-in.
    pub fn secrets_of(&self, account_id: &str) -> Secrets {
        Secrets {
            directory: self.config().data.join("accounts").join(account_id),
            account: account_id.into(),
            key_store: self.config().key_store,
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
        self.run(move |secrets| {
            let mut names = secrets.read()?;
            let stored = secrets.key_store && key_store::set(&secrets.entry(&name), &value);
            names.insert(name, (!stored).then_some(value));
            secrets.write(&names)
        })
        .await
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
        self.run(move |secrets| {
            let mut names = secrets.read()?;
            match names.remove(&name) {
                Some(None) => key_store::delete(&secrets.entry(&name))?,
                Some(_) => {}
                None => return Ok(()),
            }
            secrets.write(&names)
        })
        .await
    }

    /// Deletes all secrets of the account. Call this before you delete the directory of the account.
    pub async fn clear(&self) -> Result<()> {
        self.run(|secrets| {
            let mut names = secrets.read()?;
            for name in names.keys().cloned().collect::<Vec<_>>() {
                if names.remove(&name) == Some(None) {
                    key_store::delete(&secrets.entry(&name))?;
                }
                secrets.write(&names)?;
            }
            Ok(())
        })
        .await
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
        format!("{}/{name}", self.account)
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

    fn secrets(directory: &std::path::Path, account: &str) -> Secrets {
        Secrets {
            directory: directory.join(account),
            account: account.into(),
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

    #[tokio::test]
    async fn accounts_do_not_share_values() {
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (secrets(dir.path(), "a"), secrets(dir.path(), "b"));
        a.set("token", "one").await.unwrap();
        assert_eq!(b.get("token").await.unwrap(), None);
        b.set("token", "two").await.unwrap();
        a.clear().await.unwrap();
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
        a.clear().await.unwrap();
        assert_eq!(a.get("token").await.unwrap(), None);
    }
}
