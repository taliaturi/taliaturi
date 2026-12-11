use std::ops::Range;

// Shown in place of a saved password. It can't be a real one: these characters would have to be
// percent-encoded inside a connection string.
pub const HIDDEN_PASSWORD: &str = "••••••••";

// Position of the password in `scheme://user:password@hosts/...`, if there is a non-empty one.
fn password_range(connection_string: &str) -> Option<Range<usize>> {
    let start = connection_string.find("://")? + 3;
    let rest = &connection_string[start..];

    // Hosts and options never contain '@', so the last one before the options ends the credentials,
    // even when a password holds characters that should have been encoded.
    let before_options = rest.split('?').next().unwrap_or(rest);
    let credentials = &before_options[..before_options.rfind('@')?];
    let password_start = credentials.find(':')? + 1;

    if password_start == credentials.len() {
        return None;
    }

    Some(start + password_start..start + credentials.len())
}

fn password(connection_string: &str) -> Option<&str> {
    password_range(connection_string).map(|range| &connection_string[range])
}

// The connection string with its password replaced by the placeholder; unchanged when it has none.
pub fn redact(connection_string: &str) -> String {
    match password_range(connection_string) {
        Some(range) => format!(
            "{}{HIDDEN_PASSWORD}{}",
            &connection_string[..range.start],
            &connection_string[range.end..]
        ),
        None => connection_string.to_string(),
    }
}

pub fn has_hidden_password(connection_string: &str) -> bool {
    password(connection_string) == Some(HIDDEN_PASSWORD)
}

// Puts the saved password back where an edited connection string still shows the placeholder.
// A string where the password was retyped, or that has none, is returned as it is.
pub fn restore(edited: &str, saved: Option<&str>) -> Result<String, String> {
    let Some(range) = password_range(edited).filter(|range| &edited[range.clone()] == HIDDEN_PASSWORD) else {
        // Saving the placeholder anywhere else would store a broken string and lose the password.
        if edited.contains(HIDDEN_PASSWORD) {
            return Err(
                "The hidden password must stay where it was, right after the user name. Put it back or type the password."
                    .to_string(),
            );
        }

        return Ok(edited.to_string());
    };

    let saved_password = saved.and_then(password).ok_or_else(|| {
        "The connection string still shows a hidden password, but none is saved for this connection. Type the password."
            .to_string()
    })?;

    Ok(format!("{}{saved_password}{}", &edited[..range.start], &edited[range.end..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hidden(template: &str) -> String {
        template.replace("***", HIDDEN_PASSWORD)
    }

    #[test]
    fn the_password_is_replaced_and_everything_else_is_kept() {
        assert_eq!(
            redact("mongodb://ada:s3cret@db.example.com:27017/shop?authSource=admin"),
            hidden("mongodb://ada:***@db.example.com:27017/shop?authSource=admin")
        );
        assert_eq!(
            redact("mongodb+srv://ada:p%40ss%2Fword@cluster0.example.net/?retryWrites=true"),
            hidden("mongodb+srv://ada:***@cluster0.example.net/?retryWrites=true")
        );
        assert_eq!(
            redact("mongodb://ada:pw@host1:27017,host2:27017,[::1]:27017/?replicaSet=rs0"),
            hidden("mongodb://ada:***@host1:27017,host2:27017,[::1]:27017/?replicaSet=rs0")
        );
    }

    #[test]
    fn strings_without_a_password_are_left_alone() {
        for connection_string in [
            "mongodb://localhost:27017",
            "mongodb://ada@localhost:27017",
            "mongodb://ada:@localhost:27017",
            "mongodb://localhost/?appName=a@b:c",
            "not a connection string",
            "",
        ] {
            assert_eq!(redact(connection_string), connection_string);
            assert!(!has_hidden_password(connection_string));
        }
    }

    #[test]
    fn passwords_with_unencoded_separators_are_still_hidden_completely() {
        assert_eq!(redact("mongodb://ada:pa/ss@wo:rd@host/db"), hidden("mongodb://ada:***@host/db"));
        assert_eq!(redact("mongodb://ada:pw@host/?appName=x@y"), hidden("mongodb://ada:***@host/?appName=x@y"));
    }

    #[test]
    fn an_untouched_placeholder_gets_the_saved_password_back() {
        let saved = "mongodb://ada:s3cret@old-host:27017/shop";
        let edited = hidden("mongodb://grace:***@new-host:27018/shop?tls=true");

        assert!(has_hidden_password(&edited));
        assert_eq!(
            restore(&edited, Some(saved)).unwrap(),
            "mongodb://grace:s3cret@new-host:27018/shop?tls=true"
        );
    }

    #[test]
    fn redacting_and_restoring_round_trips() {
        for saved in [
            "mongodb://ada:s3cret@host/db",
            "mongodb+srv://ada:p%40ss@cluster.example.net/?w=majority",
            "mongodb://localhost:27017",
        ] {
            assert_eq!(restore(&redact(saved), Some(saved)).unwrap(), saved);
        }
    }

    #[test]
    fn a_retyped_password_is_kept() {
        let saved = "mongodb://ada:old@host/db";

        assert_eq!(restore("mongodb://ada:new@host/db", Some(saved)).unwrap(), "mongodb://ada:new@host/db");
        assert_eq!(restore("mongodb://host/db", Some(saved)).unwrap(), "mongodb://host/db");
    }

    #[test]
    fn a_displaced_placeholder_is_refused() {
        let saved = Some("mongodb://ada:s3cret@host/db");

        for edited in ["mongodb://***@host/db", "mongodb://ada:x***@host/db", "mongodb://host/***"] {
            assert!(restore(&hidden(edited), saved).is_err(), "{edited} should be refused");
        }
    }

    #[test]
    fn a_placeholder_without_a_saved_password_is_refused() {
        let edited = hidden("mongodb://ada:***@host/db");

        assert!(restore(&edited, None).is_err());
        assert!(restore(&edited, Some("mongodb://host/db")).is_err());
    }
}
