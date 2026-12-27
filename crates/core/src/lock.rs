use std::fs::{File, TryLockError};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::{Error, Result};

/// After an update, the new process starts a moment before the end of the old one.
const WAIT: Duration = Duration::from_secs(8);

/// Permits one process for each data directory. Two processes would be one device two times, and each would overwrite
/// the files of the other. The process keeps the result until its end. The system also removes the lock after a crash.
///
/// This is not a part of `App::new`, because the tests start an app again in the same process.
pub fn lock_data(data: &Path) -> Result<Option<File>> {
    lock(data, WAIT)
}

fn lock(data: &Path, wait: Duration) -> Result<Option<File>> {
    std::fs::create_dir_all(data)?;
    let file = File::options().create(true).append(true).open(data.join("lock"))?;
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(TryLockError::WouldBlock) if start.elapsed() < wait => std::thread::sleep(Duration::from_millis(100)),
            Err(TryLockError::WouldBlock) => {
                return Err(Error::new(
                    "inUse",
                    "another Paige on this computer uses the same data directory",
                ));
            }
            // Some network drives have no locks. The app worked there before.
            Err(TryLockError::Error(_)) => return Ok(None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_directory_has_one_owner_at_a_time() {
        let data = tempfile::tempdir().unwrap();
        let first = lock(data.path(), Duration::ZERO).unwrap();
        assert!(first.is_some());
        assert_eq!(lock(data.path(), Duration::ZERO).unwrap_err().code, "inUse");
        // The second owner waits for the end of the first one.
        let ends = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            drop(first);
        });
        assert!(lock(data.path(), WAIT).unwrap().is_some());
        ends.join().unwrap();
    }
}
