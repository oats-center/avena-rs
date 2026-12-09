//! The CR6 program for a vibrating-wire device, written from its config.
//!
//! [`program`] returns the program text and the file name to store it under. The name
//! carries a hash of the text, so the program the logger runs is current exactly when
//! its name matches: the `vwire` service compares names and uploads only on a change.
//!
//! The program configures each VWIRE 305 (enabled inputs, sweep range, Steinhart-Hart
//! coefficients for inputs with a thermistor), reads dynamic frequencies every scan into
//! table `Dyn` and, once a second, the thermistors into table `Temp`. Both tables store
//! IEEE4 values with a timestamp per record, which is what [`crate::pakbus`] collects.
//! Column `8 * m + k` of a record is input `k + 1` of module `m`, the same numbering as
//! the gauge channels in [`crate::config::VwireSettings`].

use std::fmt::Write;

use anyhow::{Result, ensure};

use crate::config::{GAUGES_PER_MODULE, TEMPERATURE_CHANNEL_OFFSET, VwireSettings};

/// Table with one record per scan: the dynamic frequency of every input, Hz.
pub const DYNAMIC_TABLE: &str = "Dyn";
/// Table with one record per second: every thermistor, degrees C.
pub const TEMPERATURE_TABLE: &str = "Temp";
/// Rows per second of [`TEMPERATURE_TABLE`].
pub const TEMPERATURE_RATE_HZ: f64 = 1.0;
/// Sweep limits of the VWIRE 305, Hz.
pub const SWEEP_LIMITS_HZ: [f64; 2] = [290.0, 6000.0];
/// Fastest dynamic rate offered, Hz.
pub const MAX_RATE_HZ: f64 = 100.0;
/// Steinhart-Hart coefficients A, B, C of the 3 kOhm thermistor in most gauges.
const STEINHART_HART: [f64; 3] = [1.4051e-3, 2.369e-4, 1.019e-7];
/// Records `Temp` keeps (two hours); `Dyn` gets the rest of the memory.
const TEMPERATURE_RECORDS: u32 = 7200;

/// Writes the program for `settings`, sampling at `rate_hz`, with the gauges and
/// thermistors in `channels` enabled. Returns `(file name, text)`.
///
/// # Errors
///
/// The rate does not divide a second into whole milliseconds of at least 10, a module
/// address repeats or is outside 1..=125, there is no module, or a sweep is outside
/// [`SWEEP_LIMITS_HZ`] or empty.
pub fn program(settings: &VwireSettings, rate_hz: f64, channels: &[u8]) -> Result<(String, String)> {
    let period_ms = 1000.0 / rate_hz;
    ensure!(
        rate_hz > 0.0 && rate_hz <= MAX_RATE_HZ && period_ms.fract() == 0.0,
        "rate {rate_hz} Hz is not one of 1, 2, 4, 5, 8, 10, 20, 25, 40, 50, 100 Hz"
    );
    ensure!(!settings.modules.is_empty(), "no VWIRE 305 module");
    for (i, address) in settings.modules.iter().enumerate() {
        ensure!((1..=125).contains(address), "CPI address {address} is outside 1-125");
        ensure!(!settings.modules[..i].contains(address), "CPI address {address} is used twice");
    }

    let thermistor = |ch: u8| channels.contains(&(ch + TEMPERATURE_CHANNEL_OFFSET));
    let mut text = String::from(
        "'Written by avena for its vibrating-wire service. Changes made here are replaced.\r\nPipeLineMode\r\n",
    );
    let mut setup = String::new();
    let mut scan = String::new();
    let mut statics = String::new();
    let (mut dyn_table, mut temp_table) = (String::new(), String::new());
    for (m, address) in settings.modules.iter().enumerate() {
        let n = m + 1;
        let inputs: Vec<u8> = (0..GAUGES_PER_MODULE).map(|k| m as u8 * GAUGES_PER_MODULE + k).collect();
        let mut sweeps = Vec::new();
        for &ch in &inputs {
            let [low, high] = settings.sweep(ch);
            ensure!(
                SWEEP_LIMITS_HZ[0] <= low && low < high && high <= SWEEP_LIMITS_HZ[1],
                "sweep {low}-{high} Hz of VW{ch} is outside {}-{} Hz",
                SWEEP_LIMITS_HZ[0],
                SWEEP_LIMITS_HZ[1]
            );
            sweeps.push([low, high]);
        }
        let list = |f: &dyn Fn(usize, u8) -> String| inputs.iter().enumerate().map(|(i, &ch)| f(i, ch)).collect::<Vec<_>>().join(",");
        let stein = |c: usize| list(&|_, ch| if thermistor(ch) { format!("{:e}", STEINHART_HART[c]) } else { "0".into() });
        let constant = |v: &str| list(&|_, _| v.to_string());
        writeln!(text, "Public Freq_{n}(8)\r\nPublic Diag_{n}(8) As Long\r\nPublic Static_{n}(8)\r\nPublic Therm_{n}(8)\r\nPublic StdDev_{n}(8)\r").unwrap();
        writeln!(text, "Dim On_{n}(8) As Long = {{{}}}\r", list(&|_, ch| ((channels.contains(&ch) || thermistor(ch)) as u8).to_string())).unwrap();
        writeln!(text, "Dim Low_{n}(8) = {{{}}}\r", list(&|i, _| sweeps[i][0].to_string())).unwrap();
        writeln!(text, "Dim High_{n}(8) = {{{}}}\r", list(&|i, _| sweeps[i][1].to_string())).unwrap();
        writeln!(text, "Dim SA_{n}(8) = {{{}}}\r\nDim SB_{n}(8) = {{{}}}\r\nDim SC_{n}(8) = {{{}}}\r", stein(0), stein(1), stein(2)).unwrap();
        for (name, value, long) in [
            ("Amp", "0.002", false),
            ("Format", "0", true),
            ("Mult", "1", false),
            ("Offs", "0", false),
            ("MeanBins", "5", true),
            ("AmpBins", "5", true),
            ("RLow", "290", false),
            ("RHigh", "6000", false),
            ("Hyst", "1", false),
            ("Form", "0", true),
        ] {
            let kind = if long { " As Long" } else { "" };
            writeln!(text, "Dim {name}_{n}(8){kind} = {{{}}}\r", constant(value)).unwrap();
        }
        writeln!(
            setup,
            "CDM_VW300Config(1,{address},0,On_{n},Amp_{n},Low_{n},High_{n},Format_{n},Mult_{n},Offs_{n},SA_{n},SB_{n},SC_{n},MeanBins_{n},AmpBins_{n},RLow_{n},RHigh_{n},Hyst_{n},Form_{n})\r"
        )
        .unwrap();
        writeln!(scan, "    CDM_VW300Dynamic({address},Freq_{n}(),Diag_{n}())\r").unwrap();
        writeln!(statics, "      CDM_VW300Static({address},Static_{n}(),Therm_{n}(),StdDev_{n}())\r").unwrap();
        writeln!(dyn_table, "  Sample(8,Freq_{n}(),IEEE4)\r").unwrap();
        writeln!(temp_table, "  Sample(8,Therm_{n}(),IEEE4)\r").unwrap();
    }
    write!(
        text,
        "{setup}DataTable({DYNAMIC_TABLE},True,-1)\r\n{dyn_table}EndTable\r\n\
         DataTable({TEMPERATURE_TABLE},True,{TEMPERATURE_RECORDS})\r\n{temp_table}EndTable\r\n\
         BeginProg\r\n  CPISpeed(250)\r\n  Scan({period_ms},mSec,500,0)\r\n{scan}    CallTable {DYNAMIC_TABLE}\r\n\
         \x20   If TimeIntoInterval(0,1,Sec) Then\r\n{statics}      CallTable {TEMPERATURE_TABLE}\r\n    EndIf\r\n\
         \x20 NextScan\r\nEndProg\r\n"
    )
    .unwrap();
    Ok((format!("CPU:avena_{:08x}.CR6", fnv1a(text.as_bytes()) as u32), text))
}

/// 64-bit FNV-1a hash.
fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, &b| (hash ^ b as u64).wrapping_mul(0x0100_0000_01b3))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn settings(modules: &[u8]) -> VwireSettings {
        VwireSettings {
            logger: "192.168.15.100".into(),
            modules: modules.to_vec(),
            sweeps: HashMap::from([("1".into(), [900.0, 3400.0])]),
        }
    }

    #[test]
    fn writes_one_configuration_per_module() {
        let (name, text) = program(&settings(&[20, 10]), 100.0, &[0, 1, 2, 101, 9]).unwrap();
        assert!(name.starts_with("CPU:avena_") && name.ends_with(".CR6"));
        assert!(text.contains("CDM_VW300Config(1,20,0,On_1,"));
        assert!(text.contains("CDM_VW300Config(1,10,0,On_2,"));
        assert!(text.contains("Scan(10,mSec,500,0)"));
        // Gauges 0-2 on module 1; gauge 9 is input 2 of module 2.
        assert!(text.contains("Dim On_1(8) As Long = {1,1,1,0,0,0,0,0}"));
        assert!(text.contains("Dim On_2(8) As Long = {0,1,0,0,0,0,0,0}"));
        assert!(text.contains("Dim Low_1(8) = {290,900,290,290,290,290,290,290}"));
        // Only gauge 1 has its thermistor enabled.
        assert!(text.contains("Dim SA_1(8) = {0,1.4051e-3,0,0,0,0,0,0}"));
        assert!(text.contains("  Sample(8,Freq_2(),IEEE4)"));
        assert!(!text.replace("\r\n", "").contains('\n'), "every line ends in CR LF");
    }

    /// The name changes with the program and only with it.
    #[test]
    fn file_name_follows_the_text() {
        let a = program(&settings(&[20]), 100.0, &[0]).unwrap();
        assert_eq!(a, program(&settings(&[20]), 100.0, &[0]).unwrap());
        assert_ne!(a.0, program(&settings(&[20]), 50.0, &[0]).unwrap().0);
        assert_ne!(a.0, program(&settings(&[20]), 100.0, &[0, 100]).unwrap().0);
    }

    #[test]
    fn rejects_what_the_logger_cannot_run() {
        assert!(program(&settings(&[20]), 30.0, &[0]).is_err());
        assert!(program(&settings(&[20]), 200.0, &[0]).is_err());
        assert!(program(&settings(&[]), 100.0, &[0]).is_err());
        assert!(program(&settings(&[20, 20]), 100.0, &[0]).is_err());
        assert!(program(&settings(&[0]), 100.0, &[0]).is_err());
        let mut bad = settings(&[20]);
        bad.sweeps.insert("2".into(), [3000.0, 1000.0]);
        assert!(program(&bad, 100.0, &[0]).is_err());
        assert!(program(&settings(&[20]), 1.0, &[0]).is_ok());
    }
}
