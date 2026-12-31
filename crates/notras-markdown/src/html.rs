//! The HTML tags a note holds, as the app reads them.

/// Elements that never take a closing tag, per the HTML standard.
const VOID_ELEMENTS: [&str; 13] = [
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track",
    "wbr",
];

/// What separates the parts of a tag, per the HTML standard. A browser reads
/// any other space as part of a name or a value.
const TAG_SPACE: [char; 5] = [' ', '\t', '\n', '\x0c', '\r'];

/// The element a tag names, in lowercase.
pub(crate) fn tag_name(tag: &str) -> Option<String> {
    let rest = tag.strip_prefix('<')?;
    let name = rest.strip_prefix('/').unwrap_or(rest);
    let length = name
        .bytes()
        .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        .count();

    name.starts_with(|first: char| first.is_ascii_alphabetic())
        .then(|| name[..length].to_ascii_lowercase())
}

/// Whether a closing tag ends the element `tag` opens: a comment, a closing or
/// self-closing tag and a void element open none.
pub(crate) fn opens_pair(tag: &str) -> bool {
    !tag.starts_with("</")
        && !tag.ends_with("/>")
        && tag_name(tag).is_some_and(|name| !VOID_ELEMENTS.contains(&name.as_str()))
}

/// Whether `tag` is a `<br>` with no attribute.
pub(crate) fn is_break_tag(tag: &str) -> bool {
    tag.strip_prefix('<')
        .and_then(|rest| rest.strip_suffix('>'))
        .map(|rest| rest.strip_suffix('/').unwrap_or(rest))
        .is_some_and(|name| name.trim_end_matches(TAG_SPACE).eq_ignore_ascii_case("br"))
}

/// The value an attribute carries and what follows it, per CommonMark's
/// attribute grammar: double-quoted, single-quoted, or a bare run.
fn attribute_value(html: &str) -> Option<(&str, &str)> {
    for quote in ['"', '\''] {
        if let Some(rest) = html.strip_prefix(quote) {
            let end = rest.find(quote)?;
            return Some((&rest[..end], &rest[end + 1..]));
        }
    }
    let end = html
        .find(|c: char| TAG_SPACE.contains(&c) || matches!(c, '"' | '\'' | '=' | '<' | '>' | '`'))
        .unwrap_or(html.len());
    (end > 0).then(|| (&html[..end], &html[end..]))
}

/// Whether the app draws `html` as an image and writes it back without losing
/// anything: one complete `<img>` tag carrying only `src`, `alt`, `title` and a
/// whole positive `width`. Any other tag is the author's HTML.
pub(crate) fn is_image_tag(html: &str) -> bool {
    let Some(rest) = html.strip_prefix('<') else {
        return false;
    };
    let tag_len = rest.chars().take_while(char::is_ascii_alphanumeric).count();
    if !rest[..tag_len].eq_ignore_ascii_case("img") {
        return false;
    }
    let mut rest = &rest[tag_len..];
    let mut has_src = false;
    loop {
        let trimmed = rest.trim_start_matches(TAG_SPACE);
        if let Some(after) = trimmed
            .strip_prefix("/>")
            .or_else(|| trimmed.strip_prefix('>'))
        {
            return has_src && after.is_empty();
        }
        if trimmed.len() == rest.len() {
            return false;
        }
        let name_len = trimmed
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '.' | '-'))
            .count();
        if name_len == 0 {
            return false;
        }
        let name = trimmed[..name_len].to_ascii_lowercase();
        let after_name = &trimmed[name_len..];
        let (value, after_value) = match after_name.trim_start_matches(TAG_SPACE).strip_prefix('=')
        {
            Some(after_equals) => {
                match attribute_value(after_equals.trim_start_matches(TAG_SPACE)) {
                    Some((value, after_value)) => (Some(value), after_value),
                    None => return false,
                }
            }
            None => (None, after_name),
        };
        match name.as_str() {
            "src" => has_src = true,
            "alt" | "title" => {}
            "width" => {
                // Six digits at most, a ceiling well inside what JavaScript's
                // `Number` writes back digit for digit.
                let whole = value.is_some_and(|value| {
                    !value.starts_with('0')
                        && !value.is_empty()
                        && value.len() <= 6
                        && value.bytes().all(|b| b.is_ascii_digit())
                });
                if !whole {
                    return false;
                }
            }
            _ => return false,
        }
        rest = after_value;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_recognize_the_image_tags_the_app_draws() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../fixtures/image-tags.json")).unwrap();

        for case in &cases {
            assert_eq!(
                is_image_tag(case["html"].as_str().unwrap()),
                case["image"].as_bool().unwrap(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn should_read_a_space_only_a_browser_takes_for_one_as_part_of_a_value() {
        assert!(is_image_tag("<img src=a\u{a0}b>"));
        assert!(!is_image_tag("<img\u{b}src=a>"));
    }

    #[test]
    fn should_tell_a_break_tag_from_one_with_an_attribute() {
        for tag in ["<br>", "<BR>", "<br/>", "<br />", "<br\t>"] {
            assert!(is_break_tag(tag), "{tag}");
        }
        for tag in ["<br class=a>", "</br>", "<br / >", "<bra>", "<b>"] {
            assert!(!is_break_tag(tag), "{tag}");
        }
    }

    #[test]
    fn should_name_the_element_a_tag_opens_or_closes() {
        assert_eq!(tag_name("<B class=x>").as_deref(), Some("b"));
        assert_eq!(tag_name("</my-tag>").as_deref(), Some("my-tag"));
        assert_eq!(tag_name("<!-- a -->"), None);
    }

    #[test]
    fn should_open_a_pair_only_on_a_tag_that_takes_a_closing_one() {
        assert!(opens_pair("<b>"));
        assert!(!opens_pair("</b>"));
        assert!(!opens_pair("<b/>"));
        assert!(!opens_pair("<br>"));
        assert!(!opens_pair("<!-- a -->"));
    }
}
