//! Messages of the archive flush request, shared by the archiver and the exporter.
//!
//! The archiver keeps each channel's newest samples in an open
//! `part-NNNN.parquet.inprogress` file until its rotation window ends, and the
//! exporter reads only closed files. So before an export whose end is newer than the
//! closed files, the exporter sends a [`FlushRequest`] as a core NATS request to
//! `<root>.<site>.<box>.<source>.archive.flush` (see `subjects::archive_flush_subject`).
//! The archiver closes its open files for that source early, exactly as a rotation
//! does, and answers with a [`FlushReply`] once they are closed. Both are JSON with
//! camelCase field names.
//!
//! ```text
//! request: {"asset":1001,"channels":[8,9],"untilNs":1790000000000000000}
//! reply:   {"asset":1001,"coveredUntilNs":1790000000123000000,
//!           "coveredUntil":"2026-09-21T14:13:20.123+00:00",
//!           "channels":[{"channel":8,"coveredUntilNs":1790000000123000000,"outcome":"closed"},
//!                       {"channel":9,"coveredUntilNs":1790000000123000000,"outcome":"young-file"}]}
//! ```

#![allow(dead_code)]

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Flush request sent by the exporter.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FlushRequest {
    /// Asset the export is for. The archiver refuses a request for another asset.
    #[serde(default)]
    pub asset: Option<u32>,
    /// Channels to flush. Empty or absent: every channel the archiver writes.
    #[serde(default)]
    pub channels: Vec<u8>,
    /// Time (Unix nanoseconds) the export needs data up to. The archiver waits a
    /// short while for samples up to it that are still on their way through
    /// JetStream. Absent: the time the archiver receives the request.
    #[serde(default)]
    pub until_ns: Option<i64>,
}

/// Archiver's answer to a [`FlushRequest`], sent once the files are closed.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FlushReply {
    /// Asset of the archiver that answered.
    #[serde(default)]
    pub asset: Option<u32>,
    /// Earliest of the channels' `coveredUntilNs`: every reported channel has its
    /// samples up to this time in closed files. `None` when no channel reports one.
    #[serde(default)]
    pub covered_until_ns: Option<i64>,
    /// `coveredUntilNs` as RFC 3339, for people reading the reply.
    #[serde(default)]
    pub covered_until: Option<String>,
    /// One entry per requested channel.
    #[serde(default)]
    pub channels: Vec<ChannelFlushReport>,
    /// Why the request was refused, if it was. No files were closed then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl FlushReply {
    /// Builds a reply from the channel reports, filling the overall coverage.
    pub fn from_channels(asset: u32, channels: Vec<ChannelFlushReport>) -> Self {
        let covered_until_ns = channels.iter().filter_map(|c| c.covered_until_ns).min();
        Self {
            asset: Some(asset),
            covered_until_ns,
            covered_until: covered_until_ns.map(ns_to_rfc3339),
            channels,
            error: None,
        }
    }

    /// Builds a refusal.
    pub fn refused(asset: u32, error: impl Into<String>) -> Self {
        Self {
            asset: Some(asset),
            error: Some(error.into()),
            ..Self::default()
        }
    }

    /// Coverage reported for one channel, if any.
    pub fn channel_coverage(&self, channel: u8) -> Option<i64> {
        self.channels
            .iter()
            .find(|c| c.channel == channel)
            .and_then(|c| c.covered_until_ns)
    }
}

/// What a flush did for one channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelFlushReport {
    /// LabJack channel.
    pub channel: u8,
    /// Latest sample time (Unix nanoseconds) the archiver has written to a closed
    /// file of this channel since it started. `None` when it has closed none yet;
    /// the files on disk then tell.
    pub covered_until_ns: Option<i64>,
    /// What happened to the channel's open file.
    pub outcome: FlushOutcome,
}

/// What a flush did with one channel's open file.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum FlushOutcome {
    /// The open file was closed and its messages acked.
    Closed,
    /// The open file was younger than the minimum age and was left open.
    YoungFile,
    /// No file was open; everything written is already in closed files.
    NoOpenFile,
    /// Closing the file failed; its messages are redelivered later.
    CloseFailed,
    /// The archiver has no running writer for the channel.
    NoWriter,
    /// The writer did not answer in time.
    Timeout,
}

/// Formats Unix nanoseconds as RFC 3339 in UTC.
pub fn ns_to_rfc3339(ns: i64) -> String {
    DateTime::<Utc>::from_timestamp_nanos(ns).to_rfc3339()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The JSON shape is what the module docs show, and absent fields default.
    #[test]
    fn messages_round_trip_as_camel_case_json() {
        let request: FlushRequest = serde_json::from_str(r#"{"asset":7,"untilNs":5}"#).unwrap();
        assert_eq!(
            request,
            FlushRequest {
                asset: Some(7),
                channels: vec![],
                until_ns: Some(5)
            }
        );
        let reply = FlushReply::from_channels(
            7,
            vec![
                ChannelFlushReport {
                    channel: 8,
                    covered_until_ns: Some(2_000_000_000),
                    outcome: FlushOutcome::Closed,
                },
                ChannelFlushReport {
                    channel: 9,
                    covered_until_ns: Some(1_000_000_000),
                    outcome: FlushOutcome::YoungFile,
                },
                ChannelFlushReport {
                    channel: 10,
                    covered_until_ns: None,
                    outcome: FlushOutcome::NoWriter,
                },
            ],
        );
        assert_eq!(reply.covered_until_ns, Some(1_000_000_000));
        assert_eq!(reply.channel_coverage(8), Some(2_000_000_000));
        let json = serde_json::to_value(&reply).unwrap();
        assert_eq!(json["coveredUntil"], "1970-01-01T00:00:01+00:00");
        assert_eq!(json["channels"][1]["outcome"], "young-file");
        assert!(json.get("error").is_none());
        let back: FlushReply = serde_json::from_value(json).unwrap();
        assert_eq!(back, reply);
    }
}
