//! Where a source's data lives in the NATS subject space.
//!
//! A [`Source`] is the identity part of a device config (root, asset, site, box,
//! name, source ID). Every subject a service needs comes from one of its methods, so
//! the layout lives in one place: the streamers publish on [`Source::live`] and
//! [`Source::view`], JetStream captures [`Source::live_wildcard`], the archiver
//! consumes the live subjects and answers [`Source::flush`], and the exporter serves
//! [`Source::export_request`].
//!
//! Two layouts are supported:
//!
//! * Legacy, keyed by asset number: `avenabox.<asset>.data.chNN`, for example
//!   `avenabox.1456.data.ch11`. The root is used exactly as configured.
//! * Structured, keyed by identity: `avenars.<site>.<box>.<source>.live.chNN`, for
//!   example `avenars.i69.i69-mu1.i69-lj2.live.ch11`. Every token is passed through
//!   [`sanitize_token`].
//!
//! The structured layout is chosen when the root is `avenars` or any of site, box or
//! source ID is set. Export and flush subjects always use it. The webapp builds the
//! same subjects (`webapp/src/lib/subjects.ts`).

// Each binary uses part of this shared module.
#![allow(dead_code)]

/// Converts arbitrary identity text into a single NATS subject token.
///
/// Leading and trailing whitespace is trimmed. ASCII letters and digits are
/// lowercased, `-` and `_` are kept, and whitespace, `.` and `/` become `-`. Every
/// other character is dropped. Leading and trailing `-` are then stripped. This keeps
/// `.` (the subject separator) and the wildcards `*` and `>` out of the token.
///
/// # Examples
///
/// ```text
/// sanitize_token("I69 MU1")   -> "i69-mu1"
/// sanitize_token("site.a/b")  -> "site-a-b"
/// sanitize_token(" *> ")      -> "unknown"
/// ```
pub fn sanitize_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if ch == '-' || ch == '_' {
            out.push(ch);
        } else if ch.is_whitespace() || ch == '.' || ch == '/' {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "unknown".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Formats a channel number as the `chNN` token used in subjects (at least two digits).
pub fn pad_channel(ch: u8) -> String {
    format!("ch{:02}", ch)
}

/// Formats an asset number with the three-digit legacy width; longer numbers are kept.
pub fn pad_asset(n: u32) -> String {
    format!("{:03}", n)
}

/// Treats an empty identity field the same as a missing one, like the webapp's `||`.
fn present(value: Option<&str>) -> Option<&str> {
    value.filter(|v| !v.is_empty())
}

/// The identity fields of one source, from its config (or the exporter's environment).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Source {
    /// Subject root, for example `avenars` or `avenabox` (`nats_subject`).
    pub root: String,
    /// Asset number. The legacy layout's key and the last-resort source token;
    /// `None` only for an exporter started without `ASSET_NUMBER`.
    pub asset: Option<u32>,
    /// Site identifier.
    pub site_id: Option<String>,
    /// Box identifier.
    pub box_id: Option<String>,
    /// Device name (`labjack_name`), the source token when `source_id` is not set.
    pub name: Option<String>,
    /// Source identifier.
    pub source_id: Option<String>,
}

impl Source {
    /// Whether the structured layout applies (see the module docs).
    fn structured(&self) -> bool {
        self.root.trim() == "avenars"
            || present(self.site_id.as_deref()).is_some()
            || present(self.box_id.as_deref()).is_some()
            || present(self.source_id.as_deref()).is_some()
    }

    /// `<root>.<site>.<box>.<source>`, sanitized, with `unknown-site`, `unknown-box`
    /// and the first of source ID, name, `asset<NNN>` and `unknown-source`.
    fn prefix(&self) -> String {
        let source = match (
            present(self.source_id.as_deref()).or(present(self.name.as_deref())),
            self.asset,
        ) {
            (Some(source), _) => sanitize_token(source),
            (None, Some(asset)) => format!("asset{}", pad_asset(asset)),
            (None, None) => "unknown-source".to_string(),
        };
        format!(
            "{}.{}.{}.{source}",
            sanitize_token(&self.root),
            sanitize_token(present(self.site_id.as_deref()).unwrap_or("unknown-site")),
            sanitize_token(present(self.box_id.as_deref()).unwrap_or("unknown-box")),
        )
    }

    /// `<prefix>.<purpose>.<token>`, or `<root>.<asset>.<legacy>.<token>` in the
    /// legacy layout.
    fn data_subject(&self, purpose: &str, legacy: &str, token: &str) -> String {
        if self.structured() {
            format!("{}.{purpose}.{token}", self.prefix())
        } else {
            let asset = pad_asset(self.asset.unwrap_or(0));
            format!("{}.{asset}.{legacy}.{token}", self.root)
        }
    }

    /// Live subject of one channel: `<prefix>.live.chNN` or `<root>.<asset>.data.chNN`.
    ///
    /// ```text
    /// avenars, 1456, i69, i69-mu1, -, i69-lj2, ch 11 -> avenars.i69.i69-mu1.i69-lj2.live.ch11
    /// avenabox, 1456, ch 11                          -> avenabox.1456.data.ch11
    /// ```
    pub fn live(&self, channel: u8) -> String {
        self.data_subject("live", "data", &pad_channel(channel))
    }

    /// View subject of one channel: the live subject with the purpose token `view`.
    /// It never matches [`Source::live_wildcard`], so JetStream does not capture it.
    pub fn view(&self, channel: u8) -> String {
        self.data_subject("view", "view", &pad_channel(channel))
    }

    /// JetStream wildcard over every live channel: `<prefix>.live.*`, or
    /// `<root>.*.data.*` in the legacy layout (all assets under the root).
    pub fn live_wildcard(&self) -> String {
        if self.structured() {
            format!("{}.live.*", self.prefix())
        } else {
            format!("{}.*.data.*", self.root)
        }
    }

    /// Subject the exporter serves: `<prefix>.export.request` (always structured).
    pub fn export_request(&self) -> String {
        format!("{}.export.request", self.prefix())
    }

    /// Subject the archiver answers flush requests on: `<prefix>.archive.flush`.
    /// The exporter, which builds its subjects from its environment, and the archiver,
    /// which builds them from the config, meet here whenever they serve one source.
    pub fn flush(&self) -> String {
        format!("{}.archive.flush", self.prefix())
    }
}

/// Prefix of a box's camera subjects: `<root>.<site>.<box>.camera.video`, sanitized,
/// with `unknown-site` and `unknown-box` for blank fields. The camera belongs to the
/// box, so `camera` takes the source token's place. See the `camera` binary.
///
/// ```text
/// avenars, i69, i69-mu1 -> avenars.i69.i69-mu1.camera.video
/// ```
pub fn camera_video(root: &str, site_id: &str, box_id: &str) -> String {
    let token = |value: &str, fallback: &str| sanitize_token(if value.trim().is_empty() { fallback } else { value });
    format!("{}.{}.{}.camera.video", token(root, "avenars"), token(site_id, "unknown-site"), token(box_id, "unknown-box"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builds a source from string slices; empty strings stay empty (not `None`).
    fn source(root: &str, asset: u32, site: Option<&str>, box_id: Option<&str>, name: Option<&str>, id: Option<&str>) -> Source {
        Source {
            root: root.to_string(),
            asset: Some(asset),
            site_id: site.map(str::to_string),
            box_id: box_id.map(str::to_string),
            name: name.map(str::to_string),
            source_id: id.map(str::to_string),
        }
    }

    /// Returns whether a NATS subject matches a pattern with `*` and `>` wildcards.
    fn matches(pattern: &str, subject: &str) -> bool {
        let mut pattern = pattern.split('.');
        let mut subject = subject.split('.');
        loop {
            match (pattern.next(), subject.next()) {
                (Some(">"), Some(_)) => return true,
                (Some("*"), Some(_)) => {}
                (Some(p), Some(s)) if p == s => {}
                (None, None) => return true,
                _ => return false,
            }
        }
    }

    #[test]
    fn legacy_subjects_are_preserved() {
        let s = source("avenabox", 1456, None, None, None, None);
        assert_eq!(s.live(11), "avenabox.1456.data.ch11");
        assert_eq!(s.view(11), "avenabox.1456.view.ch11");
        assert_eq!(s.live_wildcard(), "avenabox.*.data.*");
        assert_eq!(source("avenabox", 7, Some(""), None, None, None).live(5), "avenabox.007.data.ch05");
    }

    #[test]
    fn structured_subjects_include_site_box_source_and_channel() {
        let s = source("avenars", 1456, Some("i69"), Some("i69-mu1"), Some("Unit A"), Some("i69-lj2"));
        assert_eq!(s.live(11), "avenars.i69.i69-mu1.i69-lj2.live.ch11");
        assert_eq!(s.view(11), "avenars.i69.i69-mu1.i69-lj2.view.ch11");
        assert_eq!(s.live_wildcard(), "avenars.i69.i69-mu1.i69-lj2.live.*");
        assert_eq!(s.export_request(), "avenars.i69.i69-mu1.i69-lj2.export.request");
        assert_eq!(s.flush(), "avenars.i69.i69-mu1.i69-lj2.archive.flush");
    }

    /// View subjects replace only the purpose token and are never captured.
    #[test]
    fn view_subjects_stay_out_of_the_stream() {
        let sources = [
            source("avenars", 1456, Some("i69"), Some("i69-mu1"), Some("i69-lj2"), None),
            source("avenars", 42, None, None, None, None),
            source("avenars", 7, Some(""), Some(""), Some("Unit A"), Some("")),
            source("avenabox", 1456, None, None, None, None),
            source("avenabox", 7, Some(""), None, Some("lj"), None),
            // A legacy root that itself contains dots and words like `live`.
            source("lab.live.data", 3, None, None, None, None),
        ];
        for s in sources {
            let stream = s.live_wildcard();
            for channel in [0, 5, 11, 120] {
                let (live, view) = (s.live(channel), s.view(channel));
                assert!(matches(&stream, &live), "{stream} must capture {live}");
                assert!(!matches(&stream, &view), "{stream} must not capture {view}");
                let live_tokens: Vec<&str> = live.split('.').collect();
                let view_tokens: Vec<&str> = view.split('.').collect();
                let purpose = live_tokens.len() - 2;
                for (i, (l, v)) in live_tokens.iter().zip(&view_tokens).enumerate() {
                    if i == purpose {
                        assert_eq!(*v, "view");
                    } else {
                        assert_eq!(l, v);
                    }
                }
            }
        }
    }

    /// Without identity fields every subject shares the `asset<NNN>` source token.
    #[test]
    fn subjects_without_identity_fields_use_the_asset() {
        let s = source("avenars", 42, None, None, None, None);
        assert_eq!(s.live_wildcard(), "avenars.unknown-site.unknown-box.asset042.live.*");
        assert_eq!(s.export_request(), "avenars.unknown-site.unknown-box.asset042.export.request");
    }

    /// Empty identity fields fall back the same way as missing ones, like the webapp.
    #[test]
    fn empty_identity_fields_fall_back_like_missing_ones() {
        let s = source("avenars", 7, Some(""), Some(""), Some(""), Some(""));
        assert_eq!(s.live(5), "avenars.unknown-site.unknown-box.asset007.live.ch05");
        let named = source("avenars", 7, None, None, Some("Unit A"), None);
        assert_eq!(named.live(5), "avenars.unknown-site.unknown-box.unit-a.live.ch05");
        assert_eq!(named.export_request(), "avenars.unknown-site.unknown-box.unit-a.export.request");
    }

    /// The exporter falls back to `unknown-source` only when it has no asset number.
    #[test]
    fn export_subject_without_any_source_uses_unknown_source() {
        let s = Source {
            root: "avenars".into(),
            site_id: Some("i69".into()),
            box_id: Some("i69-mu1".into()),
            ..Source::default()
        };
        assert_eq!(s.export_request(), "avenars.i69.i69-mu1.unknown-source.export.request");
    }

    #[test]
    fn sanitize_token_keeps_subjects_safe() {
        assert_eq!(sanitize_token("I69 MU1"), "i69-mu1");
        assert_eq!(sanitize_token("site.a/b"), "site-a-b");
        assert_eq!(sanitize_token(" *> "), "unknown");
        assert_eq!(pad_channel(3), "ch03");
        assert_eq!(pad_channel(120), "ch120");
        assert_eq!(pad_asset(1456), "1456");
    }

    #[test]
    fn camera_subjects_sit_beside_the_sources() {
        assert_eq!(camera_video("avenars", "i69", "I69 MU1"), "avenars.i69.i69-mu1.camera.video");
        assert_eq!(camera_video("", " ", ""), "avenars.unknown-site.unknown-box.camera.video");
    }
}
