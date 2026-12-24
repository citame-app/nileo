//! Days and times as people write them in text fields: `18/11/2026` in Spanish, ISO in English.
//! Both forms are always understood, so a pasted or remembered ISO date keeps working.
use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use chrono_tz::Tz;

use crate::i18n::Locale;

/// The text a date field shows for `date`.
pub fn day(locale: Locale, date: NaiveDate) -> String {
    match locale {
        Locale::Es => date.format("%d/%m/%Y").to_string(),
        Locale::En => date.to_string(),
    }
}

/// A complete date: `2026-11-18`, `18/11/2026` or `1/3/2026`.
pub fn parse_day(text: &str) -> Option<NaiveDate> {
    let text = text.trim();
    if text.len() == 10
        && let Ok(date) = NaiveDate::parse_from_str(text, "%Y-%m-%d")
        && date.year() > 0
        && date.to_string() == text
    {
        return Some(date);
    }
    let parts: Vec<_> = text.split('/').collect();
    let [day, month, year] = parts[..] else {
        return None;
    };
    let digits = |part: &str, sizes: std::ops::RangeInclusive<usize>| {
        (sizes.contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())
            .flatten()
    };
    let year = digits(year, 4..=4).filter(|year| *year > 0)?;
    NaiveDate::from_ymd_opt(year as i32, digits(month, 1..=2)?, digits(day, 1..=2)?)
}

/// The ISO form of a date typed into a field that is stored as text; anything else is kept as
/// written, so its own validation reports it.
pub fn iso(text: &str) -> String {
    parse_day(text).map_or_else(|| text.to_owned(), |date| date.to_string())
}

/// The text shown for a stored ISO date.
pub fn from_iso(locale: Locale, text: &str) -> String {
    parse_day(text).map_or_else(|| text.to_owned(), |date| day(locale, date))
}

/// The text a date and time field shows for `instant` in the centre's time.
pub fn moment(locale: Locale, tz: Tz, instant: DateTime<Utc>) -> String {
    let local = instant.with_timezone(&tz);
    format!(
        "{} {}",
        day(locale, local.date_naive()),
        local.format("%H:%M")
    )
}

/// A date followed by a time, `18/11/2026 10:30`.
pub fn parse_moment(text: &str) -> Option<NaiveDateTime> {
    let (date, time) = text.trim().split_once(char::is_whitespace)?;
    Some(parse_day(date)?.and_time(NaiveTime::parse_from_str(time.trim(), "%H:%M").ok()?))
}

/// Minutes into the day from a typed time: `9`, `9:30`, `9.30` or `0930`.
pub fn parse_clock(text: &str) -> Option<i64> {
    let text = text.trim();
    let (hours, minutes) = match text.split_once([':', '.']) {
        Some((hours, minutes)) if minutes.len() == 2 => (hours, minutes),
        Some(_) => return None,
        None if text.len() > 2 => text.split_at_checked(text.len() - 2)?,
        None => (text, "00"),
    };
    let number = |part: &str| {
        ((1..=2).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse::<i64>().ok())
            .flatten()
    };
    let (hours, minutes) = (number(hours)?, number(minutes)?);
    (hours < 24 && minutes < 60).then_some(hours * 60 + minutes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_read_in_both_forms_and_show_in_the_language_of_the_app() {
        let date = NaiveDate::from_ymd_opt(2026, 3, 1).unwrap();
        for text in ["2026-03-01", "01/03/2026", " 1/3/2026 "] {
            assert_eq!(parse_day(text), Some(date), "{text}");
        }
        for text in [
            "2026-3-1",
            "31/02/2026",
            "1/3/26",
            "+1/3/2026",
            "1/3",
            "",
            "0/1/2026",
        ] {
            assert_eq!(parse_day(text), None, "{text}");
        }
        assert_eq!(day(Locale::Es, date), "01/03/2026");
        assert_eq!(day(Locale::En, date), "2026-03-01");
        assert_eq!(iso("1/3/2026"), "2026-03-01");
        assert_eq!(iso("mañana"), "mañana");
        assert_eq!(from_iso(Locale::Es, "2026-03-01"), "01/03/2026");
    }

    #[test]
    fn times_are_read_as_reception_types_them() {
        for (text, minutes) in [("9", 540), ("9:30", 570), ("9.30", 570), ("0930", 570)] {
            assert_eq!(parse_clock(text), Some(minutes), "{text}");
        }
        for text in ["24", "9:3", "9:60", "", "a", "12345", "é30"] {
            assert_eq!(parse_clock(text), None, "{text}");
        }
        assert_eq!(
            parse_moment("1/3/2026 10:30"),
            parse_moment("2026-03-01 10:30")
        );
        assert_eq!(parse_moment("1/3/2026"), None);
    }
}
