pub const MAX_DIAGNOSTIC_CHARS: usize = 2_048;

const REDACTED: &str = "[REDACTED]";
const SENSITIVE_KEYS: &[&str] = &[
    "access_token",
    "refresh_token",
    "passphrase",
    "password",
    "email",
    "name",
    "otp",
    "authorization",
    "set-cookie",
    "api_key",
    "session",
    "secret",
    "token",
    "cookie",
];

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RemoteErrorDiagnostic {
    pub code: Option<String>,
    pub message: Option<String>,
    pub action: Option<String>,
    /// False means unspecified, never proof that the operation did not execute.
    pub outcome_unknown: bool,
}

pub(crate) fn safe_code(value: &str) -> Option<String> {
    (!value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'))
    .then(|| value.to_owned())
}

pub(crate) fn sanitize_text(value: &str) -> Option<String> {
    let mut sanitized = String::with_capacity(value.len().min(MAX_DIAGNOSTIC_CHARS));
    let mut sanitized_chars = 0;
    let mut index = 0;
    let mut previous_is_key = false;

    while sanitized_chars < MAX_DIAGNOSTIC_CHARS {
        let Some((character, start, next)) = next_visible(value, index) else {
            break;
        };
        if let Some(assignment) = sensitive_assignment_at(value, start, previous_is_key) {
            push_sanitized_range(
                &mut sanitized,
                &mut sanitized_chars,
                value,
                start,
                assignment.secret_start,
            );
            let (secret_end, quote) = secret_end(
                value,
                assignment.secret_start,
                assignment.is_header,
                assignment.is_name,
            );
            if let Some(quote) = quote {
                push_bounded_char(&mut sanitized, &mut sanitized_chars, quote);
            }
            push_bounded(&mut sanitized, &mut sanitized_chars, REDACTED);
            if let Some(quote) = quote {
                push_bounded_char(&mut sanitized, &mut sanitized_chars, quote);
            }
            index = secret_end;
            previous_is_key = false;
            continue;
        }
        if let Some(secret_start) = bearer_secret_at(value, start, previous_is_key) {
            push_sanitized_range(
                &mut sanitized,
                &mut sanitized_chars,
                value,
                start,
                secret_start,
            );
            let (secret_end, quote) = secret_end(value, secret_start, false, false);
            if let Some(quote) = quote {
                push_bounded_char(&mut sanitized, &mut sanitized_chars, quote);
            }
            push_bounded(&mut sanitized, &mut sanitized_chars, REDACTED);
            if let Some(quote) = quote {
                push_bounded_char(&mut sanitized, &mut sanitized_chars, quote);
            }
            index = secret_end;
            previous_is_key = false;
            continue;
        }

        push_bounded_char(&mut sanitized, &mut sanitized_chars, character);
        previous_is_key = is_key_char(character);
        index = next;
    }

    (!sanitized.trim().is_empty()).then(|| sanitized.trim().to_owned())
}

struct SensitiveAssignment {
    secret_start: usize,
    is_header: bool,
    is_name: bool,
}

fn sensitive_assignment_at(
    value: &str,
    start: usize,
    previous_is_key: bool,
) -> Option<SensitiveAssignment> {
    if previous_is_key {
        return None;
    }

    let (key, mut cursor) = if next_visible(value, start)?.0 == '\"' {
        let after_open_quote = next_visible(value, start)?.2;
        let (key, after_key) = SENSITIVE_KEYS
            .iter()
            .find_map(|&key| match_token(value, after_open_quote, key).map(|end| (key, end)))?;
        let (closing_quote, _, after_closing_quote) = next_visible(value, after_key)?;
        (closing_quote == '\"').then_some((key, after_closing_quote))?
    } else {
        SENSITIVE_KEYS
            .iter()
            .find_map(|&key| match_token(value, start, key).map(|end| (key, end)))?
    };

    if next_visible(value, cursor).is_some_and(|(character, _, _)| is_key_char(character)) {
        return None;
    }
    cursor = skip_sanitized_whitespace(value, cursor);
    let (separator, _, after_separator) = next_visible(value, cursor)?;
    if !matches!(separator, '=' | ':') {
        return None;
    }
    cursor = skip_sanitized_whitespace(value, after_separator);
    (cursor < value.len()).then_some(SensitiveAssignment {
        secret_start: cursor,
        is_header: is_header_value_key(key),
        is_name: key == "name",
    })
}

fn bearer_secret_at(value: &str, start: usize, previous_is_key: bool) -> Option<usize> {
    if previous_is_key {
        return None;
    }
    let after_bearer = match_token(value, start, "Bearer")?;
    if next_visible(value, after_bearer).is_some_and(|(character, _, _)| is_key_char(character)) {
        return None;
    }
    let secret_start = skip_sanitized_whitespace(value, after_bearer);
    (secret_start > after_bearer && secret_start < value.len()).then_some(secret_start)
}

fn secret_end(value: &str, start: usize, is_header: bool, is_name: bool) -> (usize, Option<char>) {
    if is_header {
        return (header_value_end(value, start), None);
    }
    if let Some((quote, _, _)) =
        next_visible(value, start).filter(|(character, _, _)| matches!(character, '\"' | '\''))
    {
        return quoted_secret_end(value, start, quote);
    }

    let start = bearer_value_start(value, start).unwrap_or(start);
    let mut cursor = start;
    while let Some((character, visible_start, next)) = next_visible(value, cursor) {
        if matches!(character, ',' | ';' | '}' | ']') {
            return (visible_start, None);
        }
        let whitespace_start = if character == ' ' {
            Some(visible_start)
        } else if is_name {
            character
                .is_whitespace()
                .then_some(visible_start)
                .or_else(|| hidden_whitespace_start(value, cursor, visible_start))
        } else {
            None
        };
        if let Some(whitespace_start) = whitespace_start
            && (!is_name
                || sensitive_assignment_at(
                    value,
                    skip_sanitized_whitespace(value, whitespace_start),
                    false,
                )
                .is_some())
        {
            return (whitespace_start, None);
        }
        cursor = next;
    }
    (value.len(), None)
}

fn hidden_whitespace_start(value: &str, mut cursor: usize, end: usize) -> Option<usize> {
    while cursor < end {
        if value.as_bytes()[cursor] == b'\x1b' {
            cursor = skip_terminal_sequence(value, cursor);
            continue;
        }
        let character = value[cursor..].chars().next().expect("cursor is in bounds");
        if character.is_whitespace() {
            return Some(cursor);
        }
        cursor += character.len_utf8();
    }
    None
}

fn header_value_end(value: &str, start: usize) -> usize {
    value[start..]
        .char_indices()
        .find_map(|(offset, character)| matches!(character, '\n' | '\r').then_some(start + offset))
        .unwrap_or(value.len())
}

fn quoted_secret_end(value: &str, start: usize, quote: char) -> (usize, Option<char>) {
    let mut escaped = false;
    let mut cursor = next_visible(value, start)
        .expect("secret starts with a quote")
        .2;
    while let Some((character, _, next)) = next_visible(value, cursor) {
        if !escaped && character == quote {
            return (next, Some(quote));
        }
        escaped = !escaped && character == '\\';
        if character != '\\' {
            escaped = false;
        }
        cursor = next;
    }
    (value.len(), Some(quote))
}

fn bearer_value_start(value: &str, start: usize) -> Option<usize> {
    let after_bearer = match_token(value, start, "Bearer")?;
    let secret_start = skip_sanitized_whitespace(value, after_bearer);
    (secret_start > after_bearer && secret_start < value.len()).then_some(secret_start)
}

fn match_token(value: &str, mut cursor: usize, token: &str) -> Option<usize> {
    for expected in token.chars() {
        let (actual, _, next) = next_visible(value, cursor)?;
        if !actual.eq_ignore_ascii_case(&expected) {
            return None;
        }
        cursor = next;
    }
    Some(cursor)
}

fn skip_sanitized_whitespace(value: &str, mut cursor: usize) -> usize {
    while let Some((character, start, next)) = next_visible(value, cursor) {
        if !character.is_whitespace() {
            return start;
        }
        cursor = next;
    }
    value.len()
}

fn push_sanitized_range(
    output: &mut String,
    output_chars: &mut usize,
    value: &str,
    mut cursor: usize,
    end: usize,
) {
    while *output_chars < MAX_DIAGNOSTIC_CHARS {
        let Some((character, start, next)) = next_visible(value, cursor) else {
            break;
        };
        if start >= end {
            break;
        }
        push_bounded_char(output, output_chars, character);
        cursor = next;
    }
}

fn next_visible(value: &str, mut index: usize) -> Option<(char, usize, usize)> {
    while index < value.len() {
        if value.as_bytes()[index] == b'\x1b' {
            index = skip_terminal_sequence(value, index);
            continue;
        }
        let character = value[index..].chars().next().expect("index is in bounds");
        let next = index + character.len_utf8();
        if !character.is_control() {
            return Some((character, index, next));
        }
        index = next;
    }
    None
}

fn skip_terminal_sequence(value: &str, escape_index: usize) -> usize {
    let mut index = escape_index + '\u{1b}'.len_utf8();
    let Some(next) = value[index..].chars().next() else {
        return index;
    };
    index += next.len_utf8();

    match next {
        '[' => {
            while let Some(character) = value[index..].chars().next() {
                index += character.len_utf8();
                if ('@'..='~').contains(&character) {
                    break;
                }
            }
        }
        ']' => {
            while let Some(character) = value[index..].chars().next() {
                index += character.len_utf8();
                if character == '\u{7}' {
                    break;
                }
                if character == '\u{1b}' && value[index..].starts_with('\\') {
                    index += '\\'.len_utf8();
                    break;
                }
            }
        }
        _ => {}
    }
    index
}

fn is_header_value_key(value: &str) -> bool {
    value.eq_ignore_ascii_case("authorization")
        || value.eq_ignore_ascii_case("cookie")
        || value.eq_ignore_ascii_case("set-cookie")
}

fn is_key_char(character: char) -> bool {
    character.is_ascii_alphanumeric() || matches!(character, '_' | '-')
}

fn push_bounded(output: &mut String, output_chars: &mut usize, value: &str) {
    for character in value.chars() {
        push_bounded_char(output, output_chars, character);
    }
}

fn push_bounded_char(output: &mut String, output_chars: &mut usize, character: char) {
    if *output_chars < MAX_DIAGNOSTIC_CHARS {
        output.push(character);
        *output_chars += 1;
    }
}
