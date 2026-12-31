//! The words a text shows.

/// The character HTML gives a numeric reference in the C1 range, where
/// Windows-1252 holds one.
#[rustfmt::skip]
const WINDOWS_1252: [(u32, char); 27] = [
    (0x80, '\u{20ac}'), (0x82, '\u{201a}'), (0x83, '\u{192}'), (0x84, '\u{201e}'),
    (0x85, '\u{2026}'), (0x86, '\u{2020}'), (0x87, '\u{2021}'), (0x88, '\u{2c6}'),
    (0x89, '\u{2030}'), (0x8a, '\u{160}'), (0x8b, '\u{2039}'), (0x8c, '\u{152}'),
    (0x8e, '\u{17d}'), (0x91, '\u{2018}'), (0x92, '\u{2019}'), (0x93, '\u{201c}'),
    (0x94, '\u{201d}'), (0x95, '\u{2022}'), (0x96, '\u{2013}'), (0x97, '\u{2014}'),
    (0x98, '\u{2dc}'), (0x99, '\u{2122}'), (0x9a, '\u{161}'), (0x9b, '\u{203a}'),
    (0x9c, '\u{153}'), (0x9e, '\u{17e}'), (0x9f, '\u{178}'),
];

const NAMED: [(&str, char); 4] = [
    ("&lt;", '<'),
    ("&gt;", '>'),
    ("&quot;", '"'),
    ("&amp;", '&'),
];

/// The character a numeric reference to `code_point` shows as.
fn referenced(code_point: u32) -> char {
    WINDOWS_1252
        .iter()
        .find_map(|(from, to)| (*from == code_point).then_some(*to))
        .or_else(|| char::from_u32(code_point).filter(|character| *character != '\0'))
        .unwrap_or(char::REPLACEMENT_CHARACTER)
}

/// The code point `&#` is followed by in `digits`, of `radix` and at most
/// `longest` digits, and how many bytes it takes up to its `;`.
fn numbered(digits: &str, radix: u32, longest: usize) -> Option<(u32, usize)> {
    let length = digits
        .bytes()
        .take_while(|byte| char::from(*byte).is_digit(radix))
        .count();

    ((1..=longest).contains(&length) && digits[length..].starts_with(';')).then(|| {
        let code_point = u32::from_str_radix(&digits[..length], radix)
            .expect("at most seven digits fit a code point's type");

        (code_point, length + 1)
    })
}

/// The character the reference `text` opens on shows as, and the bytes the
/// reference takes: a numeric one, or `lt`, `gt`, `quot` or `amp`.
fn reference(text: &str) -> Option<(char, usize)> {
    if let Some(digits) = text.strip_prefix("&#") {
        let (code_point, length) = match digits.strip_prefix(['x', 'X']) {
            Some(hex) => numbered(hex, 16, 6).map(|(point, length)| (point, length + 1)),
            None => numbered(digits, 10, 7),
        }?;

        return Some((referenced(code_point), length + 2));
    }

    NAMED
        .iter()
        .find_map(|(name, shown)| text.starts_with(name).then_some((*shown, name.len())))
}

/// A text's words, read from its `source`. A named character reference other
/// than `lt`, `gt`, `quot` and `amp` stays as written, so `&nbsp;` and `&copy;`
/// are text a save writes back. Comrak's `literal` stands wherever the source
/// holds no `&`.
pub(crate) fn words_of(literal: &str, source: &str) -> String {
    if !source.contains('&') {
        return literal.to_owned();
    }
    let mut words = String::with_capacity(source.len());
    let mut rest = source;

    while let Some(at) = rest.find(['\\', '&']) {
        words.push_str(&rest[..at]);
        rest = &rest[at..];

        let escaped = rest[1..]
            .chars()
            .next()
            .filter(|next| rest.starts_with('\\') && next.is_ascii_punctuation());
        let (shown, length) = match (escaped, reference(rest)) {
            (Some(punctuation), _) => (punctuation, 2),
            (None, Some(found)) => found,
            (None, None) => (if rest.starts_with('\\') { '\\' } else { '&' }, 1),
        };

        words.push(shown);
        rest = &rest[length..];
    }

    words + rest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_keep_comrak_reading_of_a_text_without_a_reference() {
        assert_eq!(words_of("a*b", r"a\*b"), "a*b");
    }

    #[test]
    fn should_keep_a_named_reference_as_written() {
        assert_eq!(
            words_of("", "&copy; &nbsp; &nGt; &amp &;"),
            "&copy; &nbsp; &nGt; &amp &;"
        );
    }

    #[test]
    fn should_decode_the_four_references_and_numeric_ones() {
        assert_eq!(
            words_of("", "&lt;&gt;&quot;&amp; &#65;&#x42;&#X43;"),
            "<>\"& ABC"
        );
    }

    #[test]
    fn should_decode_a_numeric_reference_as_a_browser_does() {
        assert_eq!(
            words_of("", "&#x80;&#0;&#xD800;&#1114112;"),
            "\u{20ac}\u{fffd}\u{fffd}\u{fffd}"
        );
    }

    #[test]
    fn should_leave_a_numeric_reference_of_too_many_digits_as_written() {
        assert_eq!(
            words_of("", "&#12345678; &#x1234567; &#;"),
            "&#12345678; &#x1234567; &#;"
        );
    }

    #[test]
    fn should_drop_the_backslash_of_an_escape_beside_a_reference() {
        assert_eq!(words_of("", r"\*x \&amp; \a &amp; y\"), r"*x &amp; \a & y\");
    }
}
