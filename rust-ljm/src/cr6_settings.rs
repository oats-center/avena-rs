//! `cr6-settings`: reads or changes a Campbell CR6's DevConfig settings over PakBus/TCP,
//! the way Campbell's Device Configuration Utility does, but from the box.
//!
//! ```text
//! cr6-settings <host>                          # list every setting
//! cr6-settings <host> set <id>=<value> ...     # stage, then commit and restart the CR6
//! ```
//!
//! A value is `ip:192.168.1.13` (four bytes), `hex:c0a8010d`, or `str:text` (with a
//! terminating zero). Setting ids differ between models and OS versions, so list them
//! first and find the one to change by its current value. Committing restarts the
//! logger; its program starts again on its own. `CR6_SECURITY_CODE` (default 0) is the
//! PakBus security code. Stop the `vwire` service first: two links from the same
//! PakBus address make the CR6 drop one.

use anyhow::{Context, Result, anyhow, bail};

// Each binary uses a different part of the PakBus client.
#[allow(dead_code)]
mod pakbus;

/// What `pakbus` needs from the service module: the time, for transaction numbers.
mod service {
    pub fn unix_now_ns() -> u64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64)
    }
}

/// Parses `<id>=<value>`.
fn parse_assignment(text: &str) -> Result<(u16, Vec<u8>)> {
    let (id, value) = text.split_once('=').ok_or_else(|| anyhow!("expected <id>=<value>, not {text:?}"))?;
    let id = id.parse().with_context(|| format!("setting id {id:?}"))?;
    let bytes = if let Some(ip) = value.strip_prefix("ip:") {
        ip.parse::<std::net::Ipv4Addr>().with_context(|| format!("IP address {ip:?}"))?.octets().to_vec()
    } else if let Some(hex) = value.strip_prefix("hex:") {
        if hex.len() % 2 != 0 {
            bail!("odd number of hex digits in {hex:?}");
        }
        (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16)).collect::<Result<_, _>>()?
    } else if let Some(text) = value.strip_prefix("str:") {
        [text.as_bytes(), &[0]].concat()
    } else {
        bail!("value {value:?} needs a prefix: ip:, hex: or str:");
    };
    Ok((id, bytes))
}

/// A setting's value for reading: hex, plus how it reads as an IP address or text.
fn describe(value: &[u8]) -> String {
    let hex: String = value.iter().map(|b| format!("{b:02x}")).collect();
    let mut out = if hex.len() > 48 { format!("{}...", &hex[..48]) } else { hex };
    if value.len() == 4 {
        out += &format!("  (ip {})", std::net::Ipv4Addr::new(value[0], value[1], value[2], value[3]));
    }
    let text = value.strip_suffix(&[0]).unwrap_or(value);
    if !text.is_empty() && text.iter().all(|b| b.is_ascii_graphic() || *b == b' ') {
        out += &format!("  {:?}", String::from_utf8_lossy(text));
    }
    out
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let host = args.first().ok_or_else(|| anyhow!("usage: cr6-settings <host> [set <id>=<value> ...]"))?;
    let security = std::env::var("CR6_SECURITY_CODE").ok().map(|v| v.parse()).transpose()?.unwrap_or(0);
    let mut logger = pakbus::Logger::connect(host, security).await?;
    println!("CR6 at {host}, PakBus address {}", logger.address());
    match args.get(1).map(String::as_str) {
        None => {
            for s in logger.settings().await? {
                let flags = format!("{}{}", if s.read_only { "ro" } else { "  " }, if s.large { " large" } else { "" });
                println!("{:5} {flags:8} {}", s.id, describe(&s.value));
            }
        }
        Some("set") => {
            let values = args[2..].iter().map(|a| parse_assignment(a)).collect::<Result<Vec<_>>>()?;
            if values.is_empty() {
                bail!("nothing to set");
            }
            let current = logger.settings().await?;
            for (id, value) in &values {
                let old = current.iter().find(|s| s.id == *id).ok_or_else(|| anyhow!("the logger has no setting {id}"))?;
                println!("{id}: {} -> {}", describe(&old.value), describe(value));
            }
            if let Err(err) = logger.set_settings(&values).await {
                logger.commit_settings(false).await.ok();
                return Err(err);
            }
            logger.commit_settings(true).await?;
            println!("Committed; the CR6 restarts with the new settings.");
        }
        Some(other) => bail!("unknown command {other:?}"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_assignments() {
        assert_eq!(parse_assignment("12=ip:192.168.1.13").unwrap(), (12, vec![192, 168, 1, 13]));
        assert_eq!(parse_assignment("3=hex:00ff").unwrap(), (3, vec![0, 255]));
        assert_eq!(parse_assignment("4=str:ab").unwrap(), (4, vec![b'a', b'b', 0]));
        assert!(parse_assignment("12=192.168.1.13").is_err());
        assert!(parse_assignment("x=ip:1.2.3.4").is_err());
    }

    #[test]
    fn describes_values() {
        assert_eq!(describe(&[192, 168, 15, 100]), "c0a80f64  (ip 192.168.15.100)");
        assert_eq!(describe(b"CR6 x\0"), "435236207800  \"CR6 x\"");
    }
}
