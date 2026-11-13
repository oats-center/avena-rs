//! Decimated "view" stream for the live plot.
//!
//! The full-rate live stream can need more bandwidth than a box's uplink has (six
//! channels at 10 kHz are about 500 kB/s). When the scan rate is above
//! [`VIEW_MAX_HZ`] the streamer therefore also publishes a thinned copy of every
//! channel for the live plot. The full-rate data is still published and archived
//! unchanged; nothing in this module touches it.
//!
//! This module is pure: it has no I/O and does not read the clock.
//!
//! # Decimation factor
//!
//! `D = ceil(rate / VIEW_MAX_HZ)`, so the view rate `rate / D` is at most
//! [`VIEW_MAX_HZ`]: 10 kHz gives 1/5 (2000 Hz), 5 kHz gives 1/3 (1666.7 Hz),
//! 4 kHz and 2.5 kHz give 1/2. At or below [`VIEW_MAX_HZ`] there is no view stream.
//!
//! # Filter
//!
//! Before every D-th sample is kept, the signal goes through a linear-phase FIR
//! low-pass (a Kaiser-windowed sinc), so nothing above the view Nyquist frequency
//! folds back into the plot. Relative to the view rate `fs_out = rate / D`:
//!
//! * passband up to `0.40 * fs_out`, ripple at most 0.01 dB;
//! * stopband from `0.50 * fs_out` (the view Nyquist), at least 80 dB down;
//! * gain exactly 1 at DC (the taps sum to 1).
//!
//! The tap count is odd, so the delay `(N - 1) / 2` is a whole number of input
//! samples and identical at every frequency: the shape of a waveform is kept.
//! The filter rings slightly on a sharp edge (about 9 % over- and undershoot on
//! an ideal step, symmetric before and after the edge). That is the price of
//! a steep cut-off with no phase distortion.
//!
//! # Timestamps
//!
//! Output `k` is the weighted sum of input samples `k*D ..= k*D + N - 1` and is
//! stamped with the time of the input sample at the centre of that window,
//! `k*D + (N - 1) / 2`. [`ViewTimeline`] takes that time from the same per-batch
//! first-sample timestamps the live messages carry, so the filter delay is fully
//! compensated and a feature has the same timestamp in view and live data.
//!
//! # Start-up and missing data
//!
//! No output is produced until a whole window of real samples exists, so there is
//! no zero-padding transient. The first view sample is stamped `(N - 1) / 2` input
//! samples after the start of the run and is published once `N` input samples have
//! arrived (259 samples, 25.9 ms, at 10 kHz; the delay itself is 129 samples,
//! 12.9 ms).
//!
//! A `NaN` input (a sample the LabJack skipped) makes every output whose window
//! contains it `NaN`, and no other. The filter has no feedback, so the `NaN`
//! leaves with the window.

use std::collections::VecDeque;
use std::sync::Arc;

/// Highest sample rate of the view stream, in Hz. Streams at or below this rate
/// have no view stream.
pub const VIEW_MAX_HZ: f64 = 2000.0;

/// Passband edge as a fraction of the view sample rate.
const PASSBAND_EDGE: f64 = 0.40;
/// Stopband edge as a fraction of the view sample rate (the view Nyquist).
const STOPBAND_EDGE: f64 = 0.50;
/// Attenuation the Kaiser design formulas are given, in dB. The requirement is
/// 80 dB; the formulas are empirical, so the design asks for a little more and
/// the tests measure the result.
const DESIGN_ATTENUATION_DB: f64 = 82.0;

/// Returns the decimation factor for a scan rate, or `None` for no view stream.
///
/// # Arguments
///
/// * `rate_hz` - Actual scan rate of the stream, in Hz.
///
/// # Examples
///
/// ```text
/// 10000.0 -> Some(5)    5000.0 -> Some(3)    4000.0 -> Some(2)
///  2500.0 -> Some(2)    2000.0 -> None       1000.0 -> None
/// ```
pub fn decimation_factor(rate_hz: f64) -> Option<usize> {
    // LJM reports the rate it achieved, which can differ from a round number by a
    // rounding error; 10000.0001 Hz must still give 5, not 6.
    let ratio = rate_hz / VIEW_MAX_HZ - 1e-6;
    if !rate_hz.is_finite() || ratio <= 1.0 {
        return None;
    }
    Some(ratio.ceil() as usize)
}

/// Modified Bessel function of the first kind, order zero.
///
/// Power series `sum(((x/2)^k / k!)^2)`, summed until a term no longer changes
/// the result.
fn bessel_i0(x: f64) -> f64 {
    let half = x / 2.0;
    let mut term = 1.0;
    let mut sum = 1.0;
    let mut k = 1.0;
    loop {
        term *= half / k;
        let add = term * term;
        sum += add;
        if add <= sum * 1e-17 {
            return sum;
        }
        k += 1.0;
    }
}

/// A designed anti-alias filter for one decimation factor.
#[derive(Debug, Clone)]
pub struct ViewFilter {
    /// Decimation factor D: one output per D inputs.
    pub factor: usize,
    /// Kaiser window shape parameter.
    pub beta: f64,
    /// Filter taps. Odd length, symmetric, sum 1.
    pub taps: Arc<[f64]>,
}

impl ViewFilter {
    /// Designs the low-pass filter for decimation by `factor`.
    ///
    /// Kaiser's formulas give the window shape `beta` and the tap count from the
    /// attenuation `A` and the transition width `dw` (radians per input sample):
    /// `beta = 0.1102 * (A - 8.7)` and `N - 1 = (A - 7.95) / (2.285 * dw)`. The
    /// count is rounded up to an odd number. The cut-off is the middle of the
    /// transition band, `0.45 * fs_out`.
    ///
    /// # Arguments
    ///
    /// * `factor` - Decimation factor, at least 2.
    ///
    /// # Panics
    ///
    /// Panics if `factor` is less than 2.
    pub fn design(factor: usize) -> Self {
        assert!(factor >= 2, "decimation factor must be at least 2");
        let d = factor as f64;
        let transition = 2.0 * std::f64::consts::PI * (STOPBAND_EDGE - PASSBAND_EDGE) / d;
        let beta = 0.1102 * (DESIGN_ATTENUATION_DB - 8.7);
        let order = ((DESIGN_ATTENUATION_DB - 7.95) / (2.285 * transition)).ceil() as usize;
        // An even order is an odd tap count.
        let order = order + order % 2;
        let len = order + 1;
        let centre = (order / 2) as f64;
        // Cut-off in cycles per input sample.
        let cutoff = 0.5 * (PASSBAND_EDGE + STOPBAND_EDGE) / d;
        let i0_beta = bessel_i0(beta);

        let mut taps: Vec<f64> = (0..len)
            .map(|n| {
                let t = n as f64 - centre;
                let x = 2.0 * std::f64::consts::PI * cutoff * t;
                let sinc = if t == 0.0 { 1.0 } else { x.sin() / x };
                let r = t / centre;
                let window = bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt()) / i0_beta;
                2.0 * cutoff * sinc * window
            })
            .collect();
        // Make the taps exactly symmetric, then scale to unity gain at DC.
        for i in 0..len / 2 {
            let mean = 0.5 * (taps[i] + taps[len - 1 - i]);
            taps[i] = mean;
            taps[len - 1 - i] = mean;
        }
        let sum: f64 = taps.iter().sum();
        for tap in taps.iter_mut() {
            *tap /= sum;
        }

        Self {
            factor,
            beta,
            taps: taps.into(),
        }
    }

    /// Delay of the filter in input samples, `(N - 1) / 2`.
    pub fn group_delay_samples(&self) -> usize {
        (self.taps.len() - 1) / 2
    }
}

/// Streaming filter-and-decimate for one channel.
///
/// Feed it the channel's samples batch by batch; batch sizes are arbitrary. It
/// keeps the samples that later windows still need (at most `N - 1`) and the
/// position of the next window, so the result does not depend on how the input
/// was split into batches.
#[derive(Debug, Clone)]
pub struct Decimator {
    taps: Arc<[f64]>,
    factor: usize,
    /// Input samples from the start of the next output's window onwards.
    pending: Vec<f64>,
}

impl Decimator {
    /// Creates a decimator at the start of a stream run.
    pub fn new(filter: &ViewFilter) -> Self {
        Self {
            taps: filter.taps.clone(),
            factor: filter.factor,
            pending: Vec::new(),
        }
    }

    /// Consumes one batch and writes the outputs that are now complete to `out`.
    ///
    /// Only the kept samples are computed: one dot product per output. A `NaN`
    /// anywhere in a window makes that output `NaN` through the arithmetic
    /// (`NaN * tap` is `NaN` even for a zero tap); later windows are unaffected.
    ///
    /// # Arguments
    ///
    /// * `input` - The channel's next samples, in order.
    /// * `out` - Cleared, then filled with the new output samples. May stay empty.
    pub fn push(&mut self, input: &[f64], out: &mut Vec<f64>) {
        out.clear();
        self.pending.extend_from_slice(input);
        let len = self.taps.len();
        let mut start = 0;
        while start + len <= self.pending.len() {
            let window = &self.pending[start..start + len];
            let sum: f64 = window.iter().zip(self.taps.iter()).map(|(x, h)| x * h).sum();
            out.push(sum);
            start += self.factor;
        }
        self.pending.drain(..start);
    }
}

/// A run of view samples with evenly spaced timestamps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewSegment {
    /// Unix time of the first view sample of the segment, in nanoseconds.
    pub first_sample_unix_ns: u64,
    /// Number of view samples in the segment.
    pub len: usize,
}

/// Timestamps for the view samples of one stream run, shared by all channels.
///
/// The streamer's clock gives every live batch a first-sample time; sample `i` of
/// the batch is at `first + i * interval`. This type remembers those batch times
/// for as long as a window centre can still fall in them, and stamps each view
/// sample with the live time of its centre input sample.
///
/// The view samples one batch completes normally form one segment. When the
/// streamer's clock adjusted the timeline between two batches, the view samples
/// on either side of the adjustment are returned as separate segments, so each
/// message's `first + i * interval` rule stays exact.
#[derive(Debug, Clone)]
pub struct ViewTimeline {
    factor: u64,
    taps_len: u64,
    /// Live sample interval in nanoseconds.
    input_interval_ns: u64,
    /// Input samples seen so far in this run.
    total_inputs: u64,
    /// Index of the next view sample to be produced.
    next_output: u64,
    /// `(index of the batch's first input sample, its Unix time in ns)`, oldest
    /// first, for the batches a window centre can still fall in.
    batches: VecDeque<(u64, u64)>,
}

impl ViewTimeline {
    /// Creates the timeline at the start of a stream run.
    ///
    /// # Arguments
    ///
    /// * `filter` - The filter the channel decimators use.
    /// * `input_interval_ns` - Live sample interval in nanoseconds.
    pub fn new(filter: &ViewFilter, input_interval_ns: u64) -> Self {
        Self {
            factor: filter.factor as u64,
            taps_len: filter.taps.len() as u64,
            input_interval_ns,
            total_inputs: 0,
            next_output: 0,
            batches: VecDeque::new(),
        }
    }

    /// Time between view samples in nanoseconds: D times the live interval.
    pub fn output_interval_ns(&self) -> u64 {
        self.factor * self.input_interval_ns
    }

    /// Records one live batch and lists the view samples it completes.
    ///
    /// The segment lengths add up to the number of samples every channel's
    /// [`Decimator::push`] returns for the same batch.
    ///
    /// # Arguments
    ///
    /// * `first_sample_unix_ns` - Time of the batch's first sample, as published
    ///   in the live message.
    /// * `batch_samples` - Samples per channel in the batch.
    /// * `segments` - Cleared, then filled with the completed view samples in order.
    pub fn push_batch(
        &mut self,
        first_sample_unix_ns: u64,
        batch_samples: usize,
        segments: &mut Vec<ViewSegment>,
    ) {
        segments.clear();
        if batch_samples == 0 {
            return;
        }
        self.batches
            .push_back((self.total_inputs, first_sample_unix_ns));
        self.total_inputs += batch_samples as u64;

        let half = (self.taps_len - 1) / 2;
        let step_ns = self.output_interval_ns();
        while self.next_output * self.factor + self.taps_len <= self.total_inputs {
            let centre = self.next_output * self.factor + half;
            // Centres only move forward, so batches before this one are finished.
            while self.batches.len() > 1 && self.batches[1].0 <= centre {
                self.batches.pop_front();
            }
            let (batch_start, batch_first_ns) = self.batches[0];
            let time_ns = batch_first_ns
                .saturating_add((centre - batch_start).saturating_mul(self.input_interval_ns));
            match segments.last_mut() {
                Some(segment)
                    if segment
                        .first_sample_unix_ns
                        .saturating_add(segment.len as u64 * step_ns)
                        == time_ns =>
                {
                    segment.len += 1;
                }
                _ => segments.push(ViewSegment {
                    first_sample_unix_ns: time_ns,
                    len: 1,
                }),
            }
            self.next_output += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::PI;

    /// Zero-phase amplitude response at `f` cycles per input sample.
    fn response(taps: &[f64], f: f64) -> f64 {
        let centre = ((taps.len() - 1) / 2) as f64;
        taps.iter()
            .enumerate()
            .map(|(n, h)| h * (2.0 * PI * f * (n as f64 - centre)).cos())
            .sum()
    }

    fn db(x: f64) -> f64 {
        20.0 * x.abs().max(1e-300).log10()
    }

    /// Returns (worst passband deviation in dB, least stopband attenuation in dB).
    fn measure(filter: &ViewFilter) -> (f64, f64) {
        let d = filter.factor as f64;
        let steps = 20_000;
        let mut ripple: f64 = 0.0;
        let mut stop: f64 = f64::NEG_INFINITY;
        for i in 0..=steps {
            let x = i as f64 / steps as f64;
            ripple = ripple.max(db(response(&filter.taps, x * PASSBAND_EDGE / d)).abs());
            let f = STOPBAND_EDGE / d + x * (0.5 - STOPBAND_EDGE / d);
            stop = stop.max(db(response(&filter.taps, f)));
        }
        (ripple, -stop)
    }

    /// Largest value of the unit step response, over every decimation phase.
    fn step_peak(taps: &[f64]) -> f64 {
        let mut sum = 0.0;
        let mut peak = f64::NEG_INFINITY;
        for h in taps {
            sum += h;
            peak = peak.max(sum);
        }
        peak
    }

    /// Runs `input` through a decimator and timeline in the given batch sizes
    /// (cycled) and returns every view sample with its timestamp.
    fn run(
        filter: &ViewFilter,
        input: &[f64],
        batch_sizes: &[usize],
        t0_ns: u64,
        interval_ns: u64,
    ) -> Vec<(u64, f64)> {
        let mut decimator = Decimator::new(filter);
        let mut timeline = ViewTimeline::new(filter, interval_ns);
        let mut out = Vec::new();
        let mut segments = Vec::new();
        let mut result = Vec::new();
        let mut pos = 0;
        let mut turn = 0;
        while pos < input.len() {
            let n = batch_sizes[turn % batch_sizes.len()].min(input.len() - pos);
            turn += 1;
            decimator.push(&input[pos..pos + n], &mut out);
            timeline.push_batch(t0_ns + pos as u64 * interval_ns, n, &mut segments);
            assert_eq!(segments.iter().map(|s| s.len).sum::<usize>(), out.len());
            let mut values = out.iter();
            for segment in &segments {
                for i in 0..segment.len {
                    let t = segment.first_sample_unix_ns
                        + i as u64 * timeline.output_interval_ns();
                    result.push((t, *values.next().unwrap()));
                }
            }
            pos += n;
        }
        result
    }

    #[test]
    fn factor_follows_the_rate() {
        assert_eq!(decimation_factor(10_000.0), Some(5));
        assert_eq!(decimation_factor(5_000.0), Some(3));
        assert_eq!(decimation_factor(4_000.0), Some(2));
        assert_eq!(decimation_factor(2_500.0), Some(2));
        assert_eq!(decimation_factor(2_000.1), Some(2));
        assert_eq!(decimation_factor(100_000.0), Some(50));
        assert_eq!(decimation_factor(2_000.0), None);
        assert_eq!(decimation_factor(1_000.0), None);
        assert_eq!(decimation_factor(0.0), None);
        assert_eq!(decimation_factor(f64::NAN), None);
        for rate in [2_500.0, 4_000.0, 5_000.0, 10_000.0, 12_345.0] {
            let d = decimation_factor(rate).unwrap() as f64;
            assert!(rate / d <= VIEW_MAX_HZ);
            assert!(rate / (d - 1.0) > VIEW_MAX_HZ);
        }
    }

    #[test]
    fn bessel_i0_matches_known_values() {
        assert_eq!(bessel_i0(0.0), 1.0);
        assert!((bessel_i0(1.0) - 1.266_065_877_752_008_4).abs() < 1e-14);
        assert!((bessel_i0(5.0) - 27.239_871_823_604_44).abs() < 1e-11);
        assert!((bessel_i0(10.0) - 2_815.716_628_466_254).abs() < 1e-8);
    }

    #[test]
    fn frequency_response_meets_the_spec() {
        for factor in [2, 3, 5] {
            let filter = ViewFilter::design(factor);
            let taps = &filter.taps;
            assert_eq!(taps.len() % 2, 1, "odd tap count");
            for i in 0..taps.len() / 2 {
                assert_eq!(taps[i], taps[taps.len() - 1 - i], "symmetric taps");
            }
            assert!((taps.iter().sum::<f64>() - 1.0).abs() < 1e-14, "DC gain");
            assert!((response(taps, 0.0) - 1.0).abs() < 1e-14);

            let (ripple_db, stop_db) = measure(&filter);
            println!(
                "D={factor}: {} taps, beta {:.4}, passband ripple {:.6} dB, stopband {:.2} dB, step overshoot {:.3} %",
                taps.len(),
                filter.beta,
                ripple_db,
                stop_db,
                (step_peak(taps) - 1.0) * 100.0
            );
            assert!(ripple_db <= 0.01, "passband ripple {ripple_db} dB");
            assert!(stop_db >= 80.0, "stopband attenuation {stop_db} dB");
        }
    }

    #[test]
    fn tap_counts_are_as_documented() {
        assert_eq!(ViewFilter::design(2).taps.len(), 105);
        assert_eq!(ViewFilter::design(3).taps.len(), 157);
        assert_eq!(ViewFilter::design(5).taps.len(), 259);
        assert_eq!(ViewFilter::design(5).group_delay_samples(), 129);
    }

    /// A passband sine keeps its amplitude, and each output equals the input
    /// evaluated at the output's reported timestamp: the delay is compensated.
    #[test]
    fn passband_sine_matches_the_input_at_the_reported_times() {
        for (rate, factor) in [(10_000.0, 5), (5_000.0, 3), (4_000.0, 2)] {
            let filter = ViewFilter::design(factor);
            let interval_ns = (1e9 / rate) as u64;
            let t0_ns = 1_800_000_000_000_000_000_u64;
            let fs_out = rate / factor as f64;
            for freq in [3.0, 0.11 * fs_out, 0.25 * fs_out, 0.399 * fs_out] {
                let wave = |t_ns: u64| {
                    let t = (t_ns - t0_ns) as f64 * 1e-9;
                    1.7 * (2.0 * PI * freq * t + 0.4).sin()
                };
                let input: Vec<f64> = (0..20_000)
                    .map(|i| wave(t0_ns + i as u64 * interval_ns))
                    .collect();
                let output = run(&filter, &input, &[1000], t0_ns, interval_ns);
                assert!(output.len() > 3000);
                let worst = output
                    .iter()
                    .map(|&(t, y)| (y - wave(t)).abs())
                    .fold(0.0, f64::max);
                // 0.01 dB of 1.7 is 2e-3; the filter does far better.
                assert!(worst < 2e-4, "rate {rate} freq {freq}: error {worst}");
                if freq > 100.0 {
                    let mean_square =
                        output.iter().map(|&(_, y)| y * y).sum::<f64>() / output.len() as f64;
                    let amplitude = (2.0 * mean_square).sqrt();
                    assert!((amplitude / 1.7 - 1.0).abs() < 5e-3, "amplitude {amplitude}");
                }
            }
        }
    }

    /// Sines above the view Nyquist do not alias into the view: 80 dB down.
    #[test]
    fn sines_above_the_output_nyquist_are_removed() {
        for (rate, factor) in [(10_000.0, 5), (5_000.0, 3), (4_000.0, 2)] {
            let filter = ViewFilter::design(factor);
            let fs_out = rate / factor as f64;
            for freq in [0.5 * fs_out, 0.55 * fs_out, 0.9 * fs_out, 1.3 * fs_out, 0.49 * rate] {
                let input: Vec<f64> = (0..20_000)
                    .map(|i| (2.0 * PI * freq * i as f64 / rate + 1.0).sin())
                    .collect();
                let output = run(&filter, &input, &[777], 0, 100_000);
                let peak = output.iter().map(|&(_, y)| y.abs()).fold(0.0, f64::max);
                assert!(db(peak) <= -80.0, "rate {rate} freq {freq}: {} dB", db(peak));
            }
        }
    }

    /// An impulse comes out as the (decimated) taps: symmetric about the impulse's
    /// own timestamp, peak at that timestamp, and small.
    #[test]
    fn impulse_response_is_symmetric_and_bounded() {
        for factor in [2, 3, 5] {
            let filter = ViewFilter::design(factor);
            let half = filter.group_delay_samples();
            // Put the impulse on an output's centre sample.
            let at = half + 40 * factor;
            let mut input = vec![0.0; at * 2 + 1];
            input[at] = 1.0;
            let output = run(&filter, &input, &[64], 0, 1000);
            let centre = output
                .iter()
                .position(|&(t, _)| t == at as u64 * 1000)
                .expect("an output at the impulse time");
            let peak = output[centre].1;
            assert_eq!(peak, filter.taps[half]);
            assert!(peak > 0.0 && peak < 1.0 / factor as f64);
            for j in 1..=(half / factor) {
                let before = output[centre - j].1;
                let after = output[centre + j].1;
                assert_eq!(before, after, "symmetric ringing");
                assert_eq!(before, filter.taps[half - j * factor]);
                assert!(before.abs() < peak);
            }
            // Outside the filter length there is nothing at all.
            assert!(output[centre + half / factor + 1..].iter().all(|&(_, y)| y == 0.0));
            // The largest side lobe is the usual sinc lobe, about a fifth of the peak.
            let lobe = filter
                .taps
                .iter()
                .fold(0.0_f64, |m, &h| m.max(-h));
            assert!(lobe / peak < 0.25, "side lobe {}", lobe / peak);
        }
    }

    /// A step settles to exactly 1 with symmetric, bounded ringing.
    #[test]
    fn step_response_overshoot_is_bounded_and_symmetric() {
        for factor in [2, 3, 5] {
            let filter = ViewFilter::design(factor);
            let taps = &filter.taps;
            let n = taps.len();

            // Every phase of the step response is a partial sum of the taps.
            let mut sums = Vec::with_capacity(n);
            let mut sum = 0.0;
            for h in taps.iter() {
                sum += h;
                sums.push(sum);
            }
            let overshoot = step_peak(taps) - 1.0;
            let undershoot = -sums.iter().copied().fold(f64::INFINITY, f64::min);
            assert!(overshoot > 0.0 && overshoot < 0.10, "overshoot {overshoot}");
            assert!((overshoot - undershoot).abs() < 1e-12, "symmetric ringing");
            for i in 0..n - 1 {
                assert!((sums[i] + sums[n - 2 - i] - 1.0).abs() < 1e-12);
            }

            // The same through the streaming path.
            let edge = 5 * n;
            let input: Vec<f64> = (0..10 * n).map(|i| if i >= edge { 1.0 } else { 0.0 }).collect();
            let output = run(&filter, &input, &[100], 0, 1000);
            let first = output.first().unwrap().1;
            let last = output.last().unwrap().1;
            assert_eq!(first, 0.0);
            assert!((last - 1.0).abs() < 1e-12);
            for &(t, y) in &output {
                assert!(y > -0.10 && y < 1.10, "step output {y}");
                // No ringing further than the filter's half length from the edge.
                let distance = (t as i64 / 1000 - edge as i64).unsigned_abs() as usize;
                if distance > n / 2 + 1 {
                    assert!(y.abs() < 1e-12 || (y - 1.0).abs() < 1e-12);
                }
            }
        }
    }

    /// The split of the input into batches does not change a single bit.
    #[test]
    fn ragged_batches_give_identical_results() {
        for factor in [2, 3, 5] {
            let filter = ViewFilter::design(factor);
            let input: Vec<f64> = (0..12_345)
                .map(|i| {
                    let x = i as f64;
                    (x * 0.013).sin() + 0.3 * (x * 0.71).cos() + ((i * 7919) % 101) as f64 * 0.01
                })
                .collect();
            let whole = run(&filter, &input, &[input.len()], 5_000, 100_000);
            assert_eq!(whole.len(), (input.len() - filter.taps.len()) / factor + 1);
            for sizes in [
                vec![1, 7, 1000, 13],
                vec![1],
                vec![2, 3, 5, 4096],
                vec![filter.taps.len() - 1, 1],
                vec![1000],
            ] {
                let ragged = run(&filter, &input, &sizes, 5_000, 100_000);
                assert_eq!(ragged.len(), whole.len());
                for (a, b) in ragged.iter().zip(&whole) {
                    assert_eq!(a.0, b.0);
                    assert_eq!(a.1.to_bits(), b.1.to_bits());
                }
            }
        }
    }

    /// A NaN input turns exactly the outputs whose window holds it into NaN.
    #[test]
    fn nan_stays_inside_its_windows() {
        let filter = ViewFilter::design(5);
        let n = filter.taps.len();
        let clean: Vec<f64> = (0..5000).map(|i| (i as f64 * 0.01).sin()).collect();
        let mut gappy = clean.clone();
        let holes = [1234, 1235, 3000];
        for &hole in &holes {
            gappy[hole] = f64::NAN;
        }
        let expected = run(&filter, &clean, &[5000], 0, 1000);
        for sizes in [vec![5000], vec![1, 7, 1000, 13]] {
            let output = run(&filter, &gappy, &sizes, 0, 1000);
            assert_eq!(output.len(), expected.len());
            let mut nans = 0;
            for (k, (&(t, y), &(_, clean_y))) in output.iter().zip(&expected).enumerate() {
                let window = k * 5..k * 5 + n;
                assert_eq!(t, (k * 5 + n / 2) as u64 * 1000);
                if holes.iter().any(|hole| window.contains(hole)) {
                    assert!(y.is_nan(), "output {k} should be NaN");
                    nans += 1;
                } else {
                    assert_eq!(y.to_bits(), clean_y.to_bits(), "output {k} should be clean");
                }
            }
            assert!(nans > 0 && nans < output.len() / 2);
            assert!(!output.last().unwrap().1.is_nan());
        }
    }

    /// Nothing is emitted until a whole window of real samples exists, and the
    /// first output is already settled.
    #[test]
    fn start_up_has_no_transient() {
        for factor in [2, 3, 5] {
            let filter = ViewFilter::design(factor);
            let n = filter.taps.len();
            let mut decimator = Decimator::new(&filter);
            let mut timeline = ViewTimeline::new(&filter, 100_000);
            let mut out = Vec::new();
            let mut segments = Vec::new();

            decimator.push(&vec![3.5; n - 1], &mut out);
            timeline.push_batch(1_000_000, n - 1, &mut segments);
            assert!(out.is_empty() && segments.is_empty());

            decimator.push(&[3.5], &mut out);
            timeline.push_batch(1_000_000 + (n as u64 - 1) * 100_000, 1, &mut segments);
            assert_eq!(out.len(), 1);
            assert!((out[0] - 3.5).abs() < 1e-12, "first output {}", out[0]);
            // Stamped at the centre of the first window: (N - 1) / 2 samples in.
            assert_eq!(
                segments,
                vec![ViewSegment {
                    first_sample_unix_ns: 1_000_000 + (n as u64 / 2) * 100_000,
                    len: 1
                }]
            );

            // A constant input stays constant from the first output on.
            decimator.push(&vec![3.5; 1000], &mut out);
            assert_eq!(out.len(), 1000 / factor);
            assert!(out.iter().all(|y| (y - 3.5).abs() < 1e-12));
        }
    }

    /// View timestamps equal the live timestamp of the centre sample even when
    /// the streamer's clock moves the timeline between batches.
    #[test]
    fn timeline_follows_clock_adjustments_exactly() {
        let filter = ViewFilter::design(5);
        let half = filter.group_delay_samples() as u64;
        let interval = 100_000_u64;
        let mut timeline = ViewTimeline::new(&filter, interval);
        assert_eq!(timeline.output_interval_ns(), 500_000);
        let mut segments = Vec::new();

        // Live time of every input sample, with a +37 us slew before batch 3 and
        // a -2 ms step before batch 5. Batch size is not a multiple of 5.
        let batch = 333_usize;
        let mut live_times: Vec<u64> = Vec::new();
        let mut first = 1_000_000_000_u64;
        let mut produced: Vec<u64> = Vec::new();
        let mut segment_counts = Vec::new();
        for b in 0..8 {
            if b == 3 {
                first += 37_000;
            }
            if b == 5 {
                first -= 2_000_000;
            }
            live_times.extend((0..batch as u64).map(|i| first + i * interval));
            timeline.push_batch(first, batch, &mut segments);
            segment_counts.push(segments.len());
            for segment in &segments {
                produced.extend(
                    (0..segment.len as u64).map(|i| segment.first_sample_unix_ns + i * 500_000),
                );
            }
            first += batch as u64 * interval;
        }

        let expected_outputs = (8 * batch - filter.taps.len()) / 5 + 1;
        assert_eq!(produced.len(), expected_outputs);
        for (k, &t) in produced.iter().enumerate() {
            assert_eq!(t, live_times[(k as u64 * 5 + half) as usize], "output {k}");
        }
        // One segment per batch, except where a window centre crosses an adjustment.
        assert_eq!(segment_counts, vec![1, 1, 1, 2, 1, 2, 1, 1]);
        // History stays bounded.
        assert!(timeline.batches.len() <= 2);
    }
}
