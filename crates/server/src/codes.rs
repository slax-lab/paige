//! Email codes and request limits. Both stay in memory, so no code is ever on the disk.
//! debt: a restart forgets them, and a second server process would not share them. Move them to a shared
//! store when one process is not enough.

use std::collections::HashMap;

use crate::Fault;

const LIFE_MS: u64 = 10 * 60 * 1000;
pub const CODE_PAUSE_MS: u64 = 60 * 1000;
const MAX_TRIES: u32 = 5;
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_PER_DAY: usize = 30;
/// More entries than this are an attack. The server then refuses new ones until the old ones end.
const MAX_ENTRIES: usize = 100_000;

/// What the mail says about the code.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Purpose {
    SignIn,
    Delete,
}

struct Code {
    code: String,
    sent_at: u64,
    tries: u32,
}

/// Each code belongs to an address and to the device that asked for it. A stranger who asks for a code for the same
/// address gets a code of their own, so the stranger cannot use up the tries of the owner.
#[derive(Default)]
pub struct Codes {
    codes: HashMap<(String, String), Code>,
    sent: Limits,
}

fn entry(email: &str, device: &str) -> (String, String) {
    (email.into(), device.into())
}

impl Codes {
    /// Makes a new code. The old code of this device stops working.
    pub fn create(&mut self, email: &str, device: &str, pause: u64, now: u64) -> Result<String, Fault> {
        self.codes.retain(|_, code| now < code.sent_at + LIFE_MS);
        // The pause is for the address, because it protects the mailbox.
        let is_early = |((to, _), code): (&(String, String), &Code)| to == email && now < code.sent_at + pause;
        if self.codes.iter().any(is_early) {
            // `TOO_SOON` sends the user to the last mail, so the code of this device must still work.
            let own = self.codes.get(&entry(email, device));
            let works = own.is_some_and(|code| code.tries < MAX_TRIES);
            return Err(if works { Fault::TOO_SOON } else { Fault::NOT_YET });
        }
        if self.codes.len() >= MAX_ENTRIES || !self.sent.allow(email, MAX_PER_DAY, DAY_MS, now) {
            return Err(Fault::TOO_MANY);
        }
        let code = random_code();
        let new = Code {
            code: code.clone(),
            sent_at: now,
            tries: 0,
        };
        self.codes.insert(entry(email, device), new);
        Ok(code)
    }

    /// The user does not need to wait because of this code, for example when its mail did not leave.
    pub fn forget(&mut self, email: &str, device: &str) {
        self.codes.remove(&entry(email, device));
    }

    /// Checks a code. A correct code works once.
    pub fn check(&mut self, email: &str, device: &str, code: &str, now: u64) -> Result<(), Fault> {
        let entry = self.codes.get_mut(&entry(email, device)).ok_or(Fault::CODE_EXPIRED)?;
        if now >= entry.sent_at + LIFE_MS || entry.tries >= MAX_TRIES {
            return Err(Fault::CODE_EXPIRED);
        }
        if entry.code != code {
            // The entry stays, so the pause between two mails still applies.
            entry.tries += 1;
            return Err(if entry.tries >= MAX_TRIES {
                Fault::CODE_EXPIRED
            } else {
                Fault::WRONG_CODE
            });
        }
        // A used code stays as an empty entry for the same reason.
        entry.tries = MAX_TRIES;
        Ok(())
    }
}

fn random_code() -> String {
    loop {
        let number = u32::from_le_bytes(crate::random::<4>());
        // The rest of the range would make small codes more probable.
        if number < 4_294_000_000 {
            return format!("{:06}", number % 1_000_000);
        }
    }
}

/// Counts events per key in a sliding window.
#[derive(Default)]
pub struct Limits(HashMap<String, (u64, Vec<u64>)>);

impl Limits {
    pub fn allow(&mut self, key: &str, max: usize, window_ms: u64, now: u64) -> bool {
        if self.0.len() >= MAX_ENTRIES {
            self.0.retain(|_, (end, _)| *end > now);
            if self.0.len() >= MAX_ENTRIES {
                return false;
            }
        }
        let (end, times) = self.0.entry(key.into()).or_default();
        times.retain(|time| now < time + window_ms);
        if times.len() >= max {
            return false;
        }
        times.push(now);
        *end = now + window_ms;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::CODE_PAUSE_MS as PAUSE_MS;
    use super::*;

    const EMAIL: &str = "a@example.com";
    const DEVICE: &str = "device";

    #[test]
    fn a_code_works_once() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, DEVICE, PAUSE_MS, 0).unwrap();
        assert_eq!(code.len(), 6);
        assert_eq!(codes.check(EMAIL, DEVICE, &code, 1), Ok(()));
        assert_eq!(codes.check(EMAIL, DEVICE, &code, 2), Err(Fault::CODE_EXPIRED));
    }

    #[test]
    fn a_code_ends_after_ten_minutes() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, DEVICE, PAUSE_MS, 0).unwrap();
        assert_eq!(codes.check(EMAIL, DEVICE, &code, LIFE_MS), Err(Fault::CODE_EXPIRED));
        assert_eq!(codes.check(EMAIL, DEVICE, &code, LIFE_MS - 1), Ok(()));
    }

    #[test]
    fn five_wrong_tries_end_a_code() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, DEVICE, PAUSE_MS, 0).unwrap();
        let wrong = if code == "000000" { "000001" } else { "000000" };
        for _ in 0..4 {
            assert_eq!(codes.check(EMAIL, DEVICE, wrong, 1), Err(Fault::WRONG_CODE));
        }
        assert_eq!(codes.check(EMAIL, DEVICE, wrong, 1), Err(Fault::CODE_EXPIRED));
        assert_eq!(codes.check(EMAIL, DEVICE, &code, 1), Err(Fault::CODE_EXPIRED));
    }

    #[test]
    fn a_second_code_needs_a_pause_and_replaces_the_first() {
        let mut codes = Codes::default();
        let first = codes.create(EMAIL, DEVICE, PAUSE_MS, 0).unwrap();
        assert_eq!(
            codes.create(EMAIL, DEVICE, PAUSE_MS, PAUSE_MS - 1),
            Err(Fault::TOO_SOON)
        );
        assert!(codes.create("b@example.com", DEVICE, PAUSE_MS, 1).is_ok());
        let second = codes.create(EMAIL, DEVICE, PAUSE_MS, PAUSE_MS).unwrap();
        if first != second {
            assert_eq!(codes.check(EMAIL, DEVICE, &first, PAUSE_MS), Err(Fault::WRONG_CODE));
        }
        assert_eq!(codes.check(EMAIL, DEVICE, &second, PAUSE_MS), Ok(()));
    }

    #[test]
    fn a_used_code_does_not_remove_the_pause() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, DEVICE, PAUSE_MS, 0).unwrap();
        codes.check(EMAIL, DEVICE, &code, 1).unwrap();
        // The last code is no help here, so the user must wait.
        assert_eq!(codes.create(EMAIL, DEVICE, PAUSE_MS, 2), Err(Fault::NOT_YET));
        assert!(codes.create(EMAIL, DEVICE, PAUSE_MS, PAUSE_MS).is_ok());
    }

    #[test]
    fn a_stranger_cannot_end_the_code_of_the_owner() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, DEVICE, PAUSE_MS, 0).unwrap();
        // The stranger has no code yet, so the last mail does not help.
        assert_eq!(codes.create(EMAIL, "stranger", PAUSE_MS, 1), Err(Fault::NOT_YET));
        assert_eq!(codes.create(EMAIL, DEVICE, PAUSE_MS, 1), Err(Fault::TOO_SOON));
        codes.create(EMAIL, "stranger", PAUSE_MS, PAUSE_MS).unwrap();
        for _ in 0..10 {
            assert!(codes.check(EMAIL, "stranger", "wrong", PAUSE_MS).is_err());
        }
        assert_eq!(codes.check(EMAIL, DEVICE, &code, PAUSE_MS), Ok(()));
    }

    #[test]
    fn a_code_works_only_for_its_device() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, DEVICE, PAUSE_MS, 0).unwrap();
        assert_eq!(codes.check(EMAIL, "stranger", &code, 1), Err(Fault::CODE_EXPIRED));
        assert_eq!(codes.check(EMAIL, DEVICE, &code, 1), Ok(()));
    }

    #[test]
    fn one_address_gets_a_limited_number_of_codes_per_day() {
        let mut codes = Codes::default();
        for number in 0..MAX_PER_DAY as u64 {
            codes.create(EMAIL, DEVICE, PAUSE_MS, number * PAUSE_MS).unwrap();
        }
        let next = MAX_PER_DAY as u64 * PAUSE_MS;
        assert_eq!(codes.create(EMAIL, DEVICE, PAUSE_MS, next), Err(Fault::TOO_MANY));
        assert!(codes.create(EMAIL, DEVICE, PAUSE_MS, next + DAY_MS).is_ok());
    }

    #[test]
    fn limits_slide_and_are_separate_per_key() {
        let mut limits = Limits::default();
        assert!(limits.allow("a", 2, 100, 0) && limits.allow("a", 2, 100, 50));
        assert!(!limits.allow("a", 2, 100, 99));
        assert!(limits.allow("b", 2, 100, 99));
        assert!(limits.allow("a", 2, 100, 100));
    }
}
