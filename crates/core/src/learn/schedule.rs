//! When an exercise comes back. See docs/spec.md section 8.

use serde::{Deserialize, Serialize};

const MINUTE: u64 = 60 * 1000;
const DAY: u64 = 24 * 60 * MINUTE;
const AFTER_MISTAKE: u64 = 10 * MINUTE;
const DAYS: [u64; 6] = [1, 3, 7, 14, 30, 60];

/// The data of a `review` record. The ID is the ID of the exercise.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub book_id: String,
    pub next_at: u64,
    /// The number of correct answers in a row that count.
    pub step: usize,
}

/// Returns the review after an answer at the time `now`.
pub fn next(book_id: &str, old: Option<&Review>, correct: bool, now: u64) -> Review {
    let review = |step, next_at| Review {
        book_id: book_id.into(),
        next_at,
        step,
    };
    match old {
        _ if !correct => review(0, now + AFTER_MISTAKE),
        // A correct answer too early shows nothing new. The old time stays.
        Some(old) if old.step > 0 && now < old.next_at => old.clone(),
        old => {
            let step = old.map_or(0, |old| old.step);
            review(step + 1, now + DAYS[step.min(DAYS.len() - 1)] * DAY)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn correct_answers_wait_longer_each_time() {
        let mut now = 1_000;
        let mut review = None;
        for days in [1, 3, 7, 14, 30, 60, 60, 60] {
            let next = next("b", review.as_ref(), true, now);
            assert_eq!(next.next_at - now, days * DAY);
            now = next.next_at;
            review = Some(next);
        }
    }

    #[test]
    fn a_mistake_starts_again_after_ten_minutes() {
        let old = Review {
            book_id: "b".into(),
            next_at: 5,
            step: 4,
        };
        let wrong = next("b", Some(&old), false, 10);
        assert_eq!((wrong.next_at, wrong.step), (10 + 10 * MINUTE, 0));
        let right = next("b", Some(&wrong), true, wrong.next_at);
        assert_eq!(right.next_at - wrong.next_at, DAY);
    }

    #[test]
    fn a_correct_answer_too_early_changes_nothing() {
        let first = next("b", None, true, 0);
        assert_eq!(next("b", Some(&first), true, 5), first);
        assert_eq!(next("b", Some(&first), false, 5).step, 0);
    }

    #[test]
    fn a_correct_answer_directly_after_a_mistake_counts() {
        let wrong = next("b", None, false, 0);
        assert_eq!(next("b", Some(&wrong), true, 5).step, 1);
    }
}
