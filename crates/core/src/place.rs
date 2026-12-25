use serde::{Deserialize, Serialize};

/// A position in the source content. See docs/spec.md section 3.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Place {
    pub unit: String,
    /// UTF-16 offsets in the plain text of the unit.
    pub start: u32,
    pub end: u32,
    pub quote: String,
}

impl Place {
    /// Finds the place in `text` again. Returns UTF-16 offsets, or `None` if the quote is gone.
    pub fn locate(&self, text: &str) -> Option<(u32, u32)> {
        let units: Vec<u16> = text.encode_utf16().collect();
        let quote: Vec<u16> = self.quote.encode_utf16().collect();
        let length = self.end.saturating_sub(self.start);
        if quote.is_empty() {
            return (self.start <= self.end && self.end as usize <= units.len()).then_some((self.start, self.end));
        }

        let start = self.start as usize;
        if units.get(start..).is_some_and(|rest| rest.starts_with(&quote)) {
            return Some((self.start, self.end.clamp(self.start, units.len() as u32)));
        }

        let found = units
            .windows(quote.len())
            .enumerate()
            .filter(|(_, window)| *window == &quote[..])
            .map(|(index, _)| index)
            .min_by_key(|index| index.abs_diff(start))? as u32;
        Some((found, found.saturating_add(length).min(units.len() as u32)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(start: u32, end: u32, quote: &str) -> Place {
        Place {
            unit: "a".into(),
            start,
            end,
            quote: quote.into(),
        }
    }

    #[test]
    fn keeps_a_correct_place() {
        assert_eq!(place(2, 4, "慢慢").locate("从前慢慢走"), Some((2, 4)));
    }

    #[test]
    fn finds_the_nearest_quote_after_the_text_moved() {
        assert_eq!(place(8, 9, "a").locate("a....a....a"), Some((10, 11)));
    }

    #[test]
    fn counts_in_utf16() {
        assert_eq!(place(0, 1, "b").locate("😀b"), Some((2, 3)));
    }

    #[test]
    fn a_point_stays_a_point() {
        assert_eq!(place(1, 1, "bc").locate("xabc"), Some((2, 2)));
    }

    #[test]
    fn reports_a_missing_quote() {
        assert_eq!(place(0, 1, "z").locate("abc"), None);
    }
    #[test]
    fn a_wrong_place_from_another_device_does_not_stop_the_app() {
        assert_eq!(place(0, u32::MAX, "b").locate("ab"), Some((1, 2)));
        assert_eq!(place(u32::MAX, u32::MAX, "b").locate("ab"), Some((1, 1)));
        assert_eq!(place(1, 0, "b").locate("ab"), Some((1, 1)));
        assert_eq!(place(2, 1, "").locate("abc"), None);
    }
}
