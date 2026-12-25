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

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Purpose {
    SignIn,
    Delete,
}

struct Code {
    code: String,
    purpose: Purpose,
    sent_at: u64,
    tries: u32,
}

#[derive(Default)]
pub struct Codes {
    codes: HashMap<String, Code>,
    sent: Limits,
}

impl Codes {
    /// Makes a new code. The old code of this address stops working.
    pub fn create(&mut self, email: &str, purpose: Purpose, pause: u64, now: u64) -> Result<String, Fault> {
        self.codes.retain(|_, code| now < code.sent_at + LIFE_MS);
        if let Some(last) = self.codes.get(email).filter(|code| now < code.sent_at + pause) {
            // `TOO_SOON` tells the user to take the last code, so that code must still work.
            let works = last.tries < MAX_TRIES && last.purpose == purpose;
            return Err(if works { Fault::TOO_SOON } else { Fault::NOT_YET });
        }
        if self.codes.len() >= MAX_ENTRIES || !self.sent.allow(email, MAX_PER_DAY, DAY_MS, now) {
            return Err(Fault::TOO_MANY);
        }
        let code = random_code();
        let entry = Code {
            code: code.clone(),
            purpose,
            sent_at: now,
            tries: 0,
        };
        self.codes.insert(email.into(), entry);
        Ok(code)
    }

    /// The mail did not leave, so the user can try again at once.
    pub fn forget(&mut self, email: &str) {
        self.codes.remove(email);
    }

    /// Checks a code. A correct code works once.
    pub fn check(&mut self, email: &str, purpose: Purpose, code: &str, now: u64) -> Result<(), Fault> {
        let Some(entry) = self.codes.get_mut(email).filter(|entry| entry.purpose == purpose) else {
            return Err(Fault::CODE_EXPIRED);
        };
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

    #[test]
    fn a_code_works_once() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 0).unwrap();
        assert_eq!(code.len(), 6);
        assert_eq!(codes.check(EMAIL, Purpose::SignIn, &code, 1), Ok(()));
        assert_eq!(codes.check(EMAIL, Purpose::SignIn, &code, 2), Err(Fault::CODE_EXPIRED));
    }

    #[test]
    fn a_code_ends_after_ten_minutes() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 0).unwrap();
        assert_eq!(
            codes.check(EMAIL, Purpose::SignIn, &code, LIFE_MS),
            Err(Fault::CODE_EXPIRED)
        );
        assert_eq!(codes.check(EMAIL, Purpose::SignIn, &code, LIFE_MS - 1), Ok(()));
    }

    #[test]
    fn five_wrong_tries_end_a_code() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 0).unwrap();
        let wrong = if code == "000000" { "000001" } else { "000000" };
        for _ in 0..4 {
            assert_eq!(codes.check(EMAIL, Purpose::SignIn, wrong, 1), Err(Fault::WRONG_CODE));
        }
        assert_eq!(codes.check(EMAIL, Purpose::SignIn, wrong, 1), Err(Fault::CODE_EXPIRED));
        assert_eq!(codes.check(EMAIL, Purpose::SignIn, &code, 1), Err(Fault::CODE_EXPIRED));
    }

    #[test]
    fn a_second_code_needs_a_pause_and_replaces_the_first() {
        let mut codes = Codes::default();
        let first = codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 0).unwrap();
        assert_eq!(
            codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, PAUSE_MS - 1),
            Err(Fault::TOO_SOON)
        );
        assert!(codes.create("b@example.com", Purpose::SignIn, PAUSE_MS, 1).is_ok());
        let second = codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, PAUSE_MS).unwrap();
        if first != second {
            assert_eq!(
                codes.check(EMAIL, Purpose::SignIn, &first, PAUSE_MS),
                Err(Fault::WRONG_CODE)
            );
        }
        assert_eq!(codes.check(EMAIL, Purpose::SignIn, &second, PAUSE_MS), Ok(()));
    }

    #[test]
    fn a_used_code_does_not_remove_the_pause() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 0).unwrap();
        codes.check(EMAIL, Purpose::SignIn, &code, 1).unwrap();
        // The last code is no help here, so the user must wait.
        assert_eq!(codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 2), Err(Fault::NOT_YET));
        assert!(codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, PAUSE_MS).is_ok());
    }

    #[test]
    fn a_code_for_another_purpose_is_no_help() {
        let mut codes = Codes::default();
        codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 0).unwrap();
        assert_eq!(codes.create(EMAIL, Purpose::Delete, PAUSE_MS, 1), Err(Fault::NOT_YET));
        assert_eq!(codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 1), Err(Fault::TOO_SOON));
    }

    #[test]
    fn a_code_serves_one_purpose() {
        let mut codes = Codes::default();
        let code = codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, 0).unwrap();
        assert_eq!(codes.check(EMAIL, Purpose::Delete, &code, 1), Err(Fault::CODE_EXPIRED));
    }

    #[test]
    fn one_address_gets_a_limited_number_of_codes_per_day() {
        let mut codes = Codes::default();
        for number in 0..MAX_PER_DAY as u64 {
            codes
                .create(EMAIL, Purpose::SignIn, PAUSE_MS, number * PAUSE_MS)
                .unwrap();
        }
        let next = MAX_PER_DAY as u64 * PAUSE_MS;
        assert_eq!(
            codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, next),
            Err(Fault::TOO_MANY)
        );
        assert!(codes.create(EMAIL, Purpose::SignIn, PAUSE_MS, next + DAY_MS).is_ok());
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
