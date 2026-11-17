//! NATS subject builders for LabJack live data and archive exports.
//!
//! The streamer publishes each channel's scans on a live subject, the archiver
//! consumes the same subjects from local JetStream and writes Parquet, and the exporter
//! listens on an export request subject. All of them build their subject names here
//! so the layouts stay in one place.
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
//! source ID is set (see [`uses_structured_namespace`]).

#![allow(dead_code)]

/// Converts arbitrary identity text into a single NATS subject token.
///
/// Leading and trailing whitespace is trimmed. ASCII letters and digits are
/// lowercased, `-` and `_` are kept, and whitespace, `.` and `/` become `-`. Every
/// other character is dropped. Leading and trailing `-` are then stripped. This keeps
/// `.` (the subject separator) and the wildcards `*` and `>` out of the token.
///
/// # Arguments
///
/// * `raw` - Identity text such as a site ID, box ID or LabJack name.
///
/// # Returns
///
/// The sanitized token, or `unknown` if nothing usable remains.
///
/// # Examples
///
/// ```text
/// sanitize_token("I69 MU1")   -> "i69-mu1"
/// sanitize_token("site.a/b")  -> "site-a-b"
/// sanitize_token(" *> ")      -> "unknown"
/// ```
fn sanitize_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if ch.is_whitespace() || ch == '.' || ch == '/' {
            out.push('-');
        }
    }

    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "unknown".to_string()
    } else {
        out
    }
}

/// Formats a LabJack channel number as the `chNN` token used in subjects.
///
/// The number is zero-padded to at least two digits.
///
/// # Arguments
///
/// * `ch` - LabJack channel number.
///
/// # Examples
///
/// ```text
/// pad_channel(3)   -> "ch03"
/// pad_channel(11)  -> "ch11"
/// pad_channel(120) -> "ch120"
/// ```
pub fn pad_channel(ch: u8) -> String {
    format!("ch{ch:02}")
}

/// Formats an asset number with the three-digit legacy subject width.
///
/// The number is zero-padded to at least three digits; longer numbers are not
/// truncated.
///
/// # Arguments
///
/// * `n` - Asset number.
///
/// # Examples
///
/// ```text
/// pad_asset(7)    -> "007"
/// pad_asset(1456) -> "1456"
/// ```
pub fn pad_asset(n: u32) -> String {
    format!("{n:03}")
}

/// Treats an empty identity field the same as a missing one.
///
/// The webapp builds the same subjects with JavaScript `||` fallbacks, where an empty
/// string counts as missing. Doing the same here keeps both sides on one subject when
/// a config has `""` in an identity field.
///
/// # Arguments
///
/// * `value` - Identity field from the config or environment.
///
/// # Returns
///
/// `None` if `value` is `None` or an empty string, otherwise `value`.
fn present(value: Option<&str>) -> Option<&str> {
    value.filter(|v| !v.is_empty())
}

/// Picks the source token shared by every structured subject.
///
/// The first of `source_id`, `labjack_name` and `asset<NNN>` that is present is used,
/// passed through [`sanitize_token`]. Live channel subjects, the stream wildcard and
/// the export request subject all go through this function, so a config without
/// identity fields still produces a stream that matches its own channels and an
/// export subject that the webapp can find. The webapp (`webapp/src/lib/subjects.ts`)
/// uses the same order. `unknown-source` is only used when there is no asset number
/// either, which can happen for the exporter when neither `SOURCE_ID`, `LABJACK_NAME`
/// nor `ASSET_NUMBER` is set.
///
/// # Arguments
///
/// * `source_id` - Configured source ID, if any.
/// * `labjack_name` - LabJack name, if any.
/// * `asset` - Asset number, if known.
///
/// # Examples
///
/// ```text
/// (Some("i69-lj2"), Some("Unit A"), Some(42)) -> "i69-lj2"
/// (None, Some("Unit A"), Some(42))            -> "unit-a"
/// (None, None, Some(42))                      -> "asset042"
/// (None, None, None)                          -> "unknown-source"
/// ```
fn source_token(source_id: Option<&str>, labjack_name: Option<&str>, asset: Option<u32>) -> String {
    match (present(source_id).or(present(labjack_name)), asset) {
        (Some(source), _) => sanitize_token(source),
        (None, Some(asset)) => format!("asset{}", pad_asset(asset)),
        (None, None) => "unknown-source".to_string(),
    }
}

/// Decides whether a config should use the structured subject namespace.
///
/// # Arguments
///
/// * `nats_subject` - Configured subject root, for example `avenabox` or `avenars`.
/// * `site_id` - Configured site ID, if any.
/// * `box_id` - Configured box ID, if any.
/// * `source_id` - Configured source ID, if any.
///
/// # Returns
///
/// `true` if the trimmed root is exactly `avenars` or any of the three IDs is set and
/// not empty. A LabJack name alone does not switch to the structured layout.
fn uses_structured_namespace(
    nats_subject: &str,
    site_id: Option<&str>,
    box_id: Option<&str>,
    source_id: Option<&str>,
) -> bool {
    nats_subject.trim() == "avenars"
        || present(site_id).is_some()
        || present(box_id).is_some()
        || present(source_id).is_some()
}

/// Builds the live-data subject for one LabJack channel.
///
/// Legacy configs use `<root>.<asset>.data.<channel>`, with the root used as given.
/// Structured configs use `<root>.<site>.<box>.<source>.live.<channel>`, with every
/// token passed through [`sanitize_token`]. In the structured layout a missing or empty
/// site or box becomes `unknown-site` or `unknown-box`, and the source is chosen by
/// [`source_token`]: the first of `source_id`, `labjack_name` or `asset<NNN>` that is
/// set.
///
/// # Arguments
///
/// * `nats_subject` - Subject root, for example `avenabox` or `avenars`.
/// * `asset` - Asset number. Used in the legacy layout and as the last-resort source
///   token in the structured layout.
/// * `channel` - LabJack channel number, formatted by [`pad_channel`].
/// * `site_id` - Site ID for the structured layout.
/// * `box_id` - Box ID for the structured layout.
/// * `labjack_name` - LabJack name, used as the source when `source_id` is `None`.
/// * `source_type` - Accepted for config compatibility; not used in the subject.
/// * `source_id` - Source ID for the structured layout.
///
/// # Examples
///
/// ```text
/// ("avenabox", 1456, 11, None, None, None, None, None)
///     -> "avenabox.1456.data.ch11"
/// ("avenars", 1456, 11, Some("i69"), Some("i69-mu1"), Some("i69-lj2"), None, None)
///     -> "avenars.i69.i69-mu1.i69-lj2.live.ch11"
/// ("avenars", 42, 3, None, None, None, None, None)
///     -> "avenars.unknown-site.unknown-box.asset042.live.ch03"
/// ```
pub fn live_labjack_channel_subject(
    nats_subject: &str,
    asset: u32,
    channel: u8,
    site_id: Option<&str>,
    box_id: Option<&str>,
    labjack_name: Option<&str>,
    source_type: Option<&str>,
    source_id: Option<&str>,
) -> String {
    if !uses_structured_namespace(nats_subject, site_id, box_id, source_id) {
        return format!(
            "{}.{}.data.{}",
            nats_subject,
            pad_asset(asset),
            pad_channel(channel)
        );
    }

    let root = sanitize_token(nats_subject);
    let site_id = sanitize_token(present(site_id).unwrap_or("unknown-site"));
    let box_id = sanitize_token(present(box_id).unwrap_or("unknown-box"));
    let source_id = source_token(source_id, labjack_name, Some(asset));

    let _ = source_type;

    format!(
        "{root}.{site_id}.{box_id}.{source_id}.live.{}",
        pad_channel(channel)
    )
}

/// Builds the view subject for one LabJack channel.
///
/// The view subject carries the decimated copy of a fast channel for the live plot
/// (see the `view` module of the streamer). It is the live subject from
/// [`live_labjack_channel_subject`] with the purpose token replaced by `view`:
/// `<root>.<site>.<box>.<source>.view.<channel>` for structured configs and
/// `<root>.<asset>.view.<channel>` for legacy ones (where the live token is
/// `data`). It never matches the wildcard from [`live_labjack_stream_subject`], so
/// JetStream does not capture it and it is not archived.
///
/// The arguments are those of [`live_labjack_channel_subject`].
///
/// # Examples
///
/// ```text
/// ("avenabox", 1456, 11, None, None, None, None, None)
///     -> "avenabox.1456.view.ch11"
/// ("avenars", 1456, 11, Some("i69"), Some("i69-mu1"), Some("i69-lj2"), None, None)
///     -> "avenars.i69.i69-mu1.i69-lj2.view.ch11"
/// ```
#[allow(clippy::too_many_arguments)]
pub fn view_labjack_channel_subject(
    nats_subject: &str,
    asset: u32,
    channel: u8,
    site_id: Option<&str>,
    box_id: Option<&str>,
    labjack_name: Option<&str>,
    source_type: Option<&str>,
    source_id: Option<&str>,
) -> String {
    let live = live_labjack_channel_subject(
        nats_subject,
        asset,
        channel,
        site_id,
        box_id,
        labjack_name,
        source_type,
        source_id,
    );
    // The purpose token is the second to last; the channel token has no dots.
    let (head, channel_token) = live.rsplit_once('.').unwrap_or(("", &live));
    let (prefix, _purpose) = head.rsplit_once('.').unwrap_or(("", head));
    format!("{prefix}.view.{channel_token}")
}

/// Builds the JetStream subject wildcard for all live channels from one source.
///
/// Legacy configs get `<root>.*.data.*`, which matches every asset under the root.
/// Structured configs get `<root>.<site>.<box>.<source>.live.*`, with the same tokens
/// and fallbacks as [`live_labjack_channel_subject`], so the wildcard always matches
/// the channel subjects built from the same config.
///
/// # Arguments
///
/// * `nats_subject` - Subject root, for example `avenabox` or `avenars`.
/// * `asset` - Asset number, the last-resort source token in the structured layout.
///   Not used in the legacy layout, whose wildcard covers every asset.
/// * `site_id` - Site ID for the structured layout.
/// * `box_id` - Box ID for the structured layout.
/// * `labjack_name` - LabJack name, used as the source when `source_id` is `None`.
/// * `source_type` - Accepted for config compatibility; not used in the subject.
/// * `source_id` - Source ID for the structured layout.
///
/// # Examples
///
/// ```text
/// ("avenabox", 1456, None, None, None, None, None)
///     -> "avenabox.*.data.*"
/// ("avenars", 1456, Some("i69"), Some("i69-mu1"), Some("i69-lj2"), None, None)
///     -> "avenars.i69.i69-mu1.i69-lj2.live.*"
/// ("avenars", 42, None, None, None, None, None)
///     -> "avenars.unknown-site.unknown-box.asset042.live.*"
/// ```
pub fn live_labjack_stream_subject(
    nats_subject: &str,
    asset: u32,
    site_id: Option<&str>,
    box_id: Option<&str>,
    labjack_name: Option<&str>,
    source_type: Option<&str>,
    source_id: Option<&str>,
) -> String {
    if !uses_structured_namespace(nats_subject, site_id, box_id, source_id) {
        return format!("{nats_subject}.*.data.*");
    }

    let root = sanitize_token(nats_subject);
    let site_id = sanitize_token(present(site_id).unwrap_or("unknown-site"));
    let box_id = sanitize_token(present(box_id).unwrap_or("unknown-box"));
    let source_id = source_token(source_id, labjack_name, Some(asset));

    let _ = source_type;

    format!("{root}.{site_id}.{box_id}.{source_id}.live.*")
}

/// Builds the NATS request subject that the exporter serves archive exports on.
///
/// Always uses the structured layout `<root>.<site>.<box>.<source>.export.request`,
/// whatever the root, with every token passed through [`sanitize_token`]. Missing or
/// empty IDs become `unknown-site` and `unknown-box`, and the source is chosen by
/// [`source_token`] exactly as for the live subjects, so the webapp reaches the
/// exporter with the subject it derives from the source's config.
///
/// # Arguments
///
/// * `nats_subject` - Subject root, for example `avenars`.
/// * `asset` - Asset number, the last-resort source token, if known.
/// * `site_id` - Site ID.
/// * `box_id` - Box ID.
/// * `labjack_name` - LabJack name, used as the source when `source_id` is not set.
/// * `source_type` - Accepted for config compatibility; not used in the subject.
/// * `source_id` - Source ID.
///
/// # Examples
///
/// ```text
/// ("avenars", None, Some("i69"), Some("i69-mu1"), None, Some("labjack"), Some("i69-lj2"))
///     -> "avenars.i69.i69-mu1.i69-lj2.export.request"
/// ("avenars", Some(42), None, None, None, None, None)
///     -> "avenars.unknown-site.unknown-box.asset042.export.request"
/// ```
pub fn archive_export_request_subject(
    nats_subject: &str,
    asset: Option<u32>,
    site_id: Option<&str>,
    box_id: Option<&str>,
    labjack_name: Option<&str>,
    source_type: Option<&str>,
    source_id: Option<&str>,
) -> String {
    let root = sanitize_token(nats_subject);
    let site = sanitize_token(present(site_id).unwrap_or("unknown-site"));
    let box_id = sanitize_token(present(box_id).unwrap_or("unknown-box"));
    let source_id = source_token(source_id, labjack_name, asset);

    let _ = source_type;

    format!("{root}.{site}.{box_id}.{source_id}.export.request")
}

/// Builds the NATS subject on which the archiver accepts flush requests.
///
/// `<root>.<site>.<box>.<source>.archive.flush`, with the same tokens and fallbacks as
/// [`archive_export_request_subject`], so the exporter (which builds the export subject
/// from its environment) and the archiver (which builds this one from the source's
/// config) meet on one subject whenever they serve the same source. The exporter sends
/// a request here before an export whose end is newer than the closed files on disk;
/// the archiver closes its open files early and replies with the time up to which data
/// is now on disk. Only the exporter sends it, so the browser needs no permission on it.
///
/// The arguments are those of [`archive_export_request_subject`].
///
/// # Examples
///
/// ```text
/// ("avenars", None, Some("i69"), Some("i69-mu1"), None, Some("labjack"), Some("i69-lj2"))
///     -> "avenars.i69.i69-mu1.i69-lj2.archive.flush"
/// ```
pub fn archive_flush_subject(
    nats_subject: &str,
    asset: Option<u32>,
    site_id: Option<&str>,
    box_id: Option<&str>,
    labjack_name: Option<&str>,
    source_type: Option<&str>,
    source_id: Option<&str>,
) -> String {
    let export = archive_export_request_subject(
        nats_subject,
        asset,
        site_id,
        box_id,
        labjack_name,
        source_type,
        source_id,
    );
    let prefix = export
        .strip_suffix(".export.request")
        .unwrap_or(export.as_str());
    format!("{prefix}.archive.flush")
}

/// Checks whether an existing stream subject is compatible with a desired one.
///
/// An exact match is compatible. When the desired subject is a legacy wildcard
/// `<prefix>.*.data.*`, an existing subject is also compatible if it starts with
/// `<prefix>.` and ends with `.data.*`, so an older per-asset pattern such as
/// `avenabox.1456.data.*` is accepted. Anything else is incompatible.
///
/// # Arguments
///
/// * `existing` - A subject already configured on the JetStream stream.
/// * `desired_namespace` - The subject the current config wants, typically from
///   [`live_labjack_stream_subject`].
///
/// # Examples
///
/// ```text
/// ("avenabox.1456.data.*", "avenabox.*.data.*")         -> true
/// ("avenabox.*.data.*", "avenabox.*.data.*")            -> true
/// ("avenars.i69.a.b.live.*", "avenars.i69.a.c.live.*")  -> false
/// ```
pub fn stream_subject_is_compatible(existing: &str, desired_namespace: &str) -> bool {
    if existing == desired_namespace {
        return true;
    }

    if let Some(prefix) = desired_namespace.strip_suffix(".*.data.*") {
        return existing.starts_with(&format!("{prefix}.")) && existing.ends_with(".data.*");
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Legacy configs keep the `<root>.<asset>.data.chNN` layout.
    #[test]
    fn legacy_subjects_are_preserved() {
        assert_eq!(
            live_labjack_channel_subject("avenabox", 1456, 11, None, None, None, None, None),
            "avenabox.1456.data.ch11"
        );
        assert_eq!(
            live_labjack_stream_subject("avenabox", 1456, None, None, None, None, None),
            "avenabox.*.data.*"
        );
    }

    /// Structured configs produce site, box and source tokens in every subject kind.
    #[test]
    fn structured_subjects_include_site_box_source_and_channel() {
        assert_eq!(
            live_labjack_channel_subject(
                "avenars",
                1456,
                11,
                Some("i69"),
                Some("i69-mu1"),
                Some("i69-lj2"),
                None,
                None,
            ),
            "avenars.i69.i69-mu1.i69-lj2.live.ch11"
        );
        assert_eq!(
            live_labjack_stream_subject(
                "avenars",
                1456,
                Some("i69"),
                Some("i69-mu1"),
                Some("i69-lj2"),
                None,
                None,
            ),
            "avenars.i69.i69-mu1.i69-lj2.live.*"
        );
        assert_eq!(
            archive_export_request_subject(
                "avenars",
                Some(1456),
                Some("i69"),
                Some("i69-mu1"),
                Some("Unit A"),
                Some("labjack"),
                Some("i69-lj2"),
            ),
            "avenars.i69.i69-mu1.i69-lj2.export.request"
        );
    }

    /// Returns whether a NATS subject matches a pattern with `*` and `>` wildcards.
    fn nats_subject_matches(pattern: &str, subject: &str) -> bool {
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

    /// View subjects replace the purpose token and are never captured by JetStream.
    #[test]
    fn view_subjects_replace_the_purpose_token_and_stay_out_of_the_stream() {
        // (root, asset, site, box, labjack name, source id)
        let configs: [(&str, u32, Option<&str>, Option<&str>, Option<&str>, Option<&str>); 6] = [
            ("avenars", 1456, Some("i69"), Some("i69-mu1"), Some("i69-lj2"), None),
            ("avenars", 42, None, None, None, None),
            ("avenars", 7, Some(""), Some(""), Some("Unit A"), Some("")),
            ("avenabox", 1456, None, None, None, None),
            ("avenabox", 7, Some(""), None, Some("lj"), None),
            // A legacy root that itself contains dots and words like `live`.
            ("lab.live.data", 3, None, None, None, None),
        ];
        for (root, asset, site, box_id, name, source) in configs {
            let stream = live_labjack_stream_subject(root, asset, site, box_id, name, None, source);
            for channel in [0, 5, 11, 120] {
                let live = live_labjack_channel_subject(
                    root, asset, channel, site, box_id, name, None, source,
                );
                let view = view_labjack_channel_subject(
                    root, asset, channel, site, box_id, name, None, source,
                );
                assert!(nats_subject_matches(&stream, &live));
                assert!(
                    !nats_subject_matches(&stream, &view),
                    "{stream} must not capture {view}"
                );
                // Same subject apart from the purpose token.
                let live_tokens: Vec<&str> = live.split('.').collect();
                let view_tokens: Vec<&str> = view.split('.').collect();
                assert_eq!(live_tokens.len(), view_tokens.len());
                let purpose = live_tokens.len() - 2;
                for (i, (l, v)) in live_tokens.iter().zip(&view_tokens).enumerate() {
                    if i == purpose {
                        assert!(*l == "live" || *l == "data");
                        assert_eq!(*v, "view");
                    } else {
                        assert_eq!(l, v);
                    }
                }
                // Older per-asset stream subjects that the streamer accepts as
                // compatible do not capture view subjects either.
                if let Some(prefix) = stream.strip_suffix(".*.data.*") {
                    let per_asset = format!("{prefix}.{}.data.*", pad_asset(asset));
                    assert!(stream_subject_is_compatible(&per_asset, &stream));
                    assert!(nats_subject_matches(&per_asset, &live));
                    assert!(!nats_subject_matches(&per_asset, &view));
                }
            }
        }

        assert_eq!(
            view_labjack_channel_subject(
                "avenars",
                1456,
                11,
                Some("i69"),
                Some("i69-mu1"),
                Some("i69-lj2"),
                None,
                None,
            ),
            "avenars.i69.i69-mu1.i69-lj2.view.ch11"
        );
        assert_eq!(
            view_labjack_channel_subject("avenabox", 1456, 11, None, None, None, None, None),
            "avenabox.1456.view.ch11"
        );
        // A view wildcard is never accepted as a stand-in for the stream subject.
        assert!(!stream_subject_is_compatible(
            "avenabox.*.view.*",
            "avenabox.*.data.*"
        ));
        assert!(!stream_subject_is_compatible(
            "avenars.i69.i69-mu1.i69-lj2.view.*",
            "avenars.i69.i69-mu1.i69-lj2.live.*"
        ));
    }

    /// Without identity fields, the stream wildcard still covers every channel subject
    /// and all three subjects share the `asset<NNN>` source token.
    #[test]
    fn stream_wildcard_matches_channels_without_identity_fields() {
        let stream = live_labjack_stream_subject("avenars", 42, None, None, None, None, None);
        assert_eq!(stream, "avenars.unknown-site.unknown-box.asset042.live.*");
        for channel in [0, 3, 11, 120] {
            let live =
                live_labjack_channel_subject("avenars", 42, channel, None, None, None, None, None);
            assert!(
                nats_subject_matches(&stream, &live),
                "{stream} should match {live}"
            );
        }
        assert_eq!(
            archive_export_request_subject("avenars", Some(42), None, None, None, None, None),
            "avenars.unknown-site.unknown-box.asset042.export.request"
        );
    }

    /// Empty identity fields fall back the same way as missing ones, like the webapp.
    #[test]
    fn empty_identity_fields_fall_back_like_missing_ones() {
        let stream =
            live_labjack_stream_subject("avenars", 7, Some(""), Some(""), Some(""), None, Some(""));
        let live = live_labjack_channel_subject(
            "avenars",
            7,
            5,
            Some(""),
            Some(""),
            Some(""),
            None,
            Some(""),
        );
        let export = archive_export_request_subject(
            "avenars",
            Some(7),
            Some(""),
            Some(""),
            Some(""),
            None,
            Some(""),
        );
        assert_eq!(stream, "avenars.unknown-site.unknown-box.asset007.live.*");
        assert_eq!(live, "avenars.unknown-site.unknown-box.asset007.live.ch05");
        assert!(nats_subject_matches(&stream, &live));
        assert_eq!(
            export,
            "avenars.unknown-site.unknown-box.asset007.export.request"
        );

        // With only a LabJack name, every subject uses it as the source.
        let stream =
            live_labjack_stream_subject("avenars", 7, None, None, Some("Unit A"), None, None);
        let live =
            live_labjack_channel_subject("avenars", 7, 5, None, None, Some("Unit A"), None, None);
        let export = archive_export_request_subject(
            "avenars",
            Some(7),
            None,
            None,
            Some("Unit A"),
            None,
            None,
        );
        assert!(nats_subject_matches(&stream, &live));
        assert_eq!(
            export,
            "avenars.unknown-site.unknown-box.unit-a.export.request"
        );

        // An empty legacy config stays in the legacy layout.
        assert_eq!(
            live_labjack_channel_subject("avenabox", 7, 5, Some(""), None, None, None, None),
            "avenabox.007.data.ch05"
        );
    }

    /// The exporter falls back to `unknown-source` only when it has no asset number.
    #[test]
    fn export_subject_without_any_source_uses_unknown_source() {
        assert_eq!(
            archive_export_request_subject(
                "avenars",
                None,
                Some("i69"),
                Some("i69-mu1"),
                None,
                None,
                None
            ),
            "avenars.i69.i69-mu1.unknown-source.export.request"
        );
    }

    /// The flush subject sits next to the export subject, with the same tokens, and
    /// the archiver (config fields) and exporter (environment) build the same one.
    #[test]
    fn flush_subject_matches_the_export_subject_tokens() {
        assert_eq!(
            archive_flush_subject(
                "avenars",
                None,
                Some("i69"),
                Some("i69-mu1"),
                None,
                Some("labjack"),
                Some("i69-lj2")
            ),
            "avenars.i69.i69-mu1.i69-lj2.archive.flush"
        );
        // Archiver side: name and asset from the config, no source ID.
        assert_eq!(
            archive_flush_subject(
                "avenars",
                Some(42),
                Some("I69"),
                Some("MU1"),
                Some("Unit A"),
                None,
                None
            ),
            "avenars.i69.mu1.unit-a.archive.flush"
        );
        assert_eq!(
            archive_flush_subject("avenars", Some(42), None, None, None, None, Some("")),
            "avenars.unknown-site.unknown-box.asset042.archive.flush"
        );
        // Never inside the live stream wildcard, so JetStream does not capture it.
        let stream = live_labjack_stream_subject("avenars", 42, None, None, None, None, None);
        assert!(!nats_subject_matches(
            &stream,
            &archive_flush_subject("avenars", Some(42), None, None, None, None, None)
        ));
    }
}
