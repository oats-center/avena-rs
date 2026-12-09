/**
 * Turns the raw volts of an export into what the download bundle holds: per channel
 * the calibrated, filtered value (for a geophone the response-corrected velocity),
 * the events, and each event's deflection (dips fitted through the geophone's response).
 *
 * Per channel, in the order the live plot path uses:
 *
 * 1. Rows whose time does not advance are dropped.
 * 2. The channel's noise filters (`../filters.ts`, causal, as on the live plot) with
 *    the calibration between the raw-volt stages and the high-/low-pass; a channel
 *    without filters is only calibrated.
 * 3. For a geophone, the response correction of `../plot/quantity.ts`.
 *
 * Events follow the accepted Python (`clean_geophones.py`): loudness is the rms over
 * {@link EVENT_RMS_SECONDS} of the value before response correction; a channel is loud
 * above {@link EVENT_FACTOR} times its median rms; a moment is loud when
 * {@link EVENT_MIN_CHANNELS} channels (all, when there are fewer) are loud together;
 * loud moments up to {@link EVENT_JOIN_SECONDS} apart are one event. Its window runs
 * from {@link EVENT_BEFORE_SECONDS} before to {@link EVENT_AFTER_SECONDS} after, and an
 * event whose peak velocity (median over geophones) is under
 * {@link EVENT_MIN_PEAK_MM_S} is dropped. Geophones are the detection channels; a
 * source without any uses all its channels, and no floor.
 *
 * Time steps need not be even: a step above {@link GAP_PERIODS} sample periods is a
 * gap. Loudness is computed within the stretches between gaps, and a channel with a
 * gap or a missing sample inside an event's window has no deflection for that event.
 * Channels may differ in length; everything is matched by time, not by index.
 *
 * Pure: no Svelte, no I/O.
 *
 * @module
 */
import { applyCalibration } from '../calibration';
import { fitDips } from '../dip-fit';
import { LinearFilterChain, MAX_FILLED_GAP_SAMPLES, planFilters, RawFilterChain, type FilterPlan } from '../filters';
import type { ChannelConfig } from '../labjack-config';
import { correctionFloorHz, correctionRuns, dipChain, geophoneResponse, LiveResponseCorrection, peakOf } from '../plot/quantity';
import type { DataPoint } from '../plot/stream';
import type { ChannelSamples } from './csv-reader';

/** Length of the rms window that measures loudness, seconds. */
export const EVENT_RMS_SECONDS = 0.1;
/** A channel is loud when its rms is above this many times its median rms. */
export const EVENT_FACTOR = 5;
/** Channels that must be loud together (all of them when there are fewer). */
export const EVENT_MIN_CHANNELS = 3;
/** Loud moments at most this far apart are one event, seconds. */
export const EVENT_JOIN_SECONDS = 8;
/** Window before the first loud moment, seconds. */
export const EVENT_BEFORE_SECONDS = 0.5;
/** Window after the last loud moment, seconds. */
export const EVENT_AFTER_SECONDS = 1.5;
/** Lowest peak velocity (median over geophones) of an event, mm/s. */
export const EVENT_MIN_PEAK_MM_S = 0.5;
/** A time step above this many sample periods is a gap. */
export const GAP_PERIODS = 1.5;
/** How far the measured rate may be from the configured one before it is used instead. */
export const RATE_TOLERANCE = 0.02;
/** Most rms values sorted for a channel's median; longer channels are sampled evenly. */
const MEDIAN_SAMPLES = 1_000_000;

/** The sample rate used for processing, and where it came from. */
export interface RateInfo {
    /** `scan_rate_hz` of the config. */
    configHz: number;
    /** 1 / median time step of the longest channel; `null` with fewer than two samples. */
    measuredHz: number | null;
    /** The rate used: the configured one unless the measured one disagrees. */
    fs: number;
    /** False when the measured rate is more than {@link RATE_TOLERANCE} off the configured one. */
    agrees: boolean;
}

/** One processed channel. */
export interface ProcessedChannel {
    /** The channel's row of the config. */
    row: ChannelConfig;
    /** Natural frequency and damping when the channel is a geophone, else `null`. */
    geophone: { f0: number; damping: number } | null;
    /** True when the response correction ran (a geophone at a high enough rate). */
    corrected: boolean;
    /** The noise filters that ran; `null` for a channel without filters. */
    plan: FilterPlan | null;
    /** Sample times, Unix ms with fraction, strictly ascending. */
    times: Float64Array;
    /** Raw values: volts, or for a vibrating-wire device Hz and °C. */
    raw: Float64Array;
    /** Unit of `raw`; `V` when absent. */
    rawUnit?: string;
    /** Calibrated and filtered values; for a geophone the corrected velocity, mm/s. */
    values: Float64Array;
    /** Index of the first sample after each gap, ascending. */
    gaps: number[];
    /** Rows dropped because their time did not advance. */
    dropped: number;
    /** Loud stretches `[from, to]`, Unix ms, when the channel takes part in detection. */
    loud: [number, number][];
    /** The channel's median rms before response correction, in its unit; `null` when not measured. */
    quietRms: number | null;
}

/** One channel's part of an event window. */
export interface EventChannel {
    channel: number;
    /** First sample of the window. */
    lo: number;
    /** One past the last sample of the window. */
    hi: number;
    /** Largest absolute value in the window; `null` without a finite sample. */
    peak: number | null;
    /** Fitted deflection, µm, one value per sample of the window; `null` unless a geophone with a gap-free window where a dip fits. */
    deflection: Float64Array | null;
    /** Largest absolute deflection, µm; `null` without deflection. */
    peakDeflection: number | null;
}

/** One detected event. */
export interface DetectedEvent {
    /** Number in time order, from 1. */
    n: number;
    /** First loud moment, Unix ms; time zero of the event. */
    loudStartMs: number;
    /** Last loud moment, Unix ms. */
    loudEndMs: number;
    /** Start of the window, Unix ms. */
    fromMs: number;
    /** End of the window, Unix ms. */
    toMs: number;
    /** Every channel with a sample in the window. */
    channels: EventChannel[];
}

/** Result of {@link processAll}. */
export interface Processed {
    rate: RateInfo;
    channels: ProcessedChannel[];
    events: DetectedEvent[];
}

/**
 * Measures a channel's sample rate from its time steps.
 *
 * @param times - Sample times, Unix ms.
 * @returns 1000 / the median positive step (of at most 100,000 steps spread over the
 *   channel), Hz; `null` when there is none.
 */
export function measuredRate(times: Float64Array): number | null {
    const steps = times.length - 1;
    if (steps < 1) return null;
    const stride = Math.max(1, Math.floor(steps / 100_000));
    const dts: number[] = [];
    for (let i = 1; i < times.length; i += stride) {
        const dt = times[i] - times[i - 1];
        if (dt > 0) dts.push(dt);
    }
    if (dts.length === 0) return null;
    dts.sort((a, b) => a - b);
    return 1000 / dts[dts.length >> 1];
}

/**
 * Chooses the sample rate: the configured one, checked against the samples.
 *
 * @param configHz - `scan_rate_hz` of the config.
 * @param samples - The channels read from the CSV.
 */
export function resolveRate(configHz: number, samples: ChannelSamples[]): RateInfo {
    const longest = samples.reduce<ChannelSamples | null>((a, b) => (a && a.times.length >= b.times.length ? a : b), null);
    const measuredHz = longest ? measuredRate(longest.times) : null;
    const valid = Number.isFinite(configHz) && configHz > 0;
    const agrees = measuredHz === null || (valid && Math.abs(measuredHz - configHz) <= RATE_TOLERANCE * configHz);
    return { configHz, measuredHz, fs: valid && agrees ? configHz : (measuredHz ?? configHz), agrees };
}

/** Drops rows whose time does not advance; returns the arrays (the same ones when nothing was dropped). */
function ascending(samples: ChannelSamples): { times: Float64Array; raw: Float64Array; dropped: number } {
    const { times, raw } = samples;
    let kept = 0;
    let last = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < times.length; i++) {
        if (!(times[i] > last)) continue;
        last = times[i];
        if (kept !== i) {
            times[kept] = times[i];
            raw[kept] = raw[i];
        }
        kept++;
    }
    const dropped = times.length - kept;
    return dropped === 0 ? { times, raw, dropped } : { times: times.slice(0, kept), raw: raw.slice(0, kept), dropped };
}

/** Calibrates and filters one channel, as the live path does (see `live-filter.ts`). */
function filterChannel(
    times: Float64Array,
    raw: Float64Array,
    row: ChannelConfig,
    plan: FilterPlan | null,
    periodMs: number
): Float64Array {
    const values = new Float64Array(raw.length);
    const calibrate = (volts: number) => {
        const value = Number.isFinite(volts) ? applyCalibration(row.calibration, volts) : Number.NaN;
        return Number.isFinite(value) ? value : Number.NaN;
    };
    if (!plan) {
        for (let i = 0; i < raw.length; i++) values[i] = calibrate(raw[i]);
        return values;
    }
    const chain = new RawFilterChain(plan);
    const linear = new LinearFilterChain(plan);
    const out: number[] = [];
    // One flag per input still inside the despike window: true for a real sample,
    // false for a missing one fed as NaN (its output is dropped).
    const real: boolean[] = [];
    let head = 0;
    let written = 0;
    const drain = () => {
        for (const y of out) {
            const filtered = linear.process(calibrate(y));
            if (real[head++]) values[written++] = filtered;
        }
        out.length = 0;
        if (head === real.length) {
            real.length = 0;
            head = 0;
        }
    };
    for (let i = 0; i < raw.length; i++) {
        if (i > 0) {
            const missing = Math.max(0, Math.round((times[i] - times[i - 1]) / periodMs) - 1);
            if (missing > MAX_FILLED_GAP_SAMPLES) {
                chain.breakSegment(missing, out);
                drain();
                linear.reset();
            } else {
                for (let k = 0; k < missing; k++) {
                    real.push(false);
                    chain.push(Number.NaN, out);
                }
            }
        }
        real.push(true);
        chain.push(Number.isFinite(raw[i]) ? raw[i] : Number.NaN, out);
        drain();
    }
    chain.flush(out);
    drain();
    return values;
}

/** Finds a channel's loud stretches and its median rms. */
function loudness(
    times: Float64Array,
    values: Float64Array,
    gaps: number[],
    fs: number
): { loud: [number, number][]; quietRms: number | null } {
    const count = values.length;
    const width = Math.max(1, Math.floor(EVENT_RMS_SECONDS * fs));
    const before = width >> 1;
    const least = Math.max(1, width >> 1);
    const rms = new Float64Array(count).fill(Number.NaN);
    const bounds = [0, ...gaps, count];
    for (let r = 0; r + 1 < bounds.length; r++) {
        const a = bounds[r];
        const b = bounds[r + 1];
        const squares = new Float64Array(b - a + 1);
        const finite = new Int32Array(b - a + 1);
        for (let i = a; i < b; i++) {
            const ok = Number.isFinite(values[i]);
            squares[i - a + 1] = squares[i - a] + (ok ? values[i] * values[i] : 0);
            finite[i - a + 1] = finite[i - a] + (ok ? 1 : 0);
        }
        for (let i = a; i < b; i++) {
            const lo = Math.max(a, i - before) - a;
            const hi = Math.min(b, i - before + width) - a;
            const n = finite[hi] - finite[lo];
            if (n >= least) rms[i] = Math.sqrt(Math.max(0, squares[hi] - squares[lo]) / n);
        }
    }
    const stride = Math.max(1, Math.ceil(count / MEDIAN_SAMPLES));
    const sample = new Float64Array(Math.ceil(count / stride));
    let kept = 0;
    for (let i = 0; i < count; i += stride) if (rms[i] === rms[i]) sample[kept++] = rms[i];
    if (kept === 0) return { loud: [], quietRms: null };
    const sorted = sample.subarray(0, kept).sort();
    const quietRms = kept % 2 ? sorted[kept >> 1] : (sorted[(kept >> 1) - 1] + sorted[kept >> 1]) / 2;
    const loud: [number, number][] = [];
    if (!(quietRms > 0)) return { loud, quietRms };
    const limit = EVENT_FACTOR * quietRms;
    // Half a period on each side, so stretches that touch on neighbouring samples overlap.
    const pad = 500 / fs;
    let gapAt = 0;
    let start = -1;
    for (let i = 0; i <= count; i++) {
        const atGap = gapAt < gaps.length && gaps[gapAt] === i;
        if (atGap) gapAt++;
        const isLoud = i < count && rms[i] > limit;
        if (start >= 0 && (!isLoud || atGap)) {
            loud.push([times[start] - pad, times[i - 1] + pad]);
            start = -1;
        }
        if (isLoud && start < 0) start = i;
    }
    return { loud, quietRms };
}

/**
 * Processes one channel.
 *
 * @param samples - The channel's rows from the CSV. Its arrays are reused, and
 *   compacted in place when rows are dropped.
 * @param row - The channel's row of the config (`channelsOf`).
 * @param fs - Sample rate, Hz (from {@link resolveRate}).
 * @param detect - Whether to find the channel's loud stretches.
 */
export function processChannel(samples: ChannelSamples, row: ChannelConfig, fs: number, detect: boolean): ProcessedChannel {
    const { times, raw, dropped } = ascending(samples);
    const periodMs = 1000 / fs;
    const gaps: number[] = [];
    for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] > GAP_PERIODS * periodMs) gaps.push(i);

    const planned = row.filters ? planFilters(row.filters, fs) : null;
    const plan = planned?.active ? planned : null;
    const values = filterChannel(times, raw, row, plan, periodMs);
    const { loud, quietRms } = detect ? loudness(times, values, gaps, fs) : { loud: [], quietRms: null };

    const geophone = geophoneResponse(row);
    const corrected = geophone !== null && correctionRuns(fs, geophone.f0);
    if (geophone && corrected) {
        // The live correction works on plot points; a block of them is reused.
        const correction = new LiveResponseCorrection(geophone.f0, geophone.damping);
        const block: DataPoint[] = Array.from({ length: 4096 }, () => ({ timestamp: 0, value: 0 }));
        for (let at = 0; at < values.length; at += block.length) {
            const count = Math.min(block.length, values.length - at);
            for (let i = 0; i < count; i++) {
                block[i].timestamp = times[at + i];
                block[i].value = values[at + i];
            }
            correction.apply(count === block.length ? block : block.slice(0, count), periodMs, true);
            for (let i = 0; i < count; i++) values[at + i] = block[i].value;
        }
    }
    return { row, geophone, corrected, plan: planned, times, raw, values, gaps, dropped, loud, quietRms };
}

/**
 * Finds the moments enough channels are loud together, and joins them into events.
 *
 * @param loud - Loud stretches of each detection channel, each sorted by time.
 * @returns First and last loud moment of each event, Unix ms, in time order.
 */
export function detectEvents(loud: [number, number][][]): [number, number][] {
    if (loud.length === 0) return [];
    const need = Math.min(EVENT_MIN_CHANNELS, loud.length);
    const edges: [number, number][] = [];
    for (const stretches of loud) {
        for (const [from, to] of stretches) {
            edges.push([from, 1]);
            edges.push([to, -1]);
        }
    }
    edges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const events: [number, number][] = [];
    let active = 0;
    let start = 0;
    for (const [time, step] of edges) {
        const was = active;
        active += step;
        if (was < need && active >= need) start = time;
        if (was >= need && active < need) {
            const last = events[events.length - 1];
            if (last && start - last[1] <= EVENT_JOIN_SECONDS * 1000) last[1] = time;
            else events.push([start, time]);
        }
    }
    return events;
}

/** First index whose time is at least `time`. */
function lowerBound(times: Float64Array, time: number): number {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] < time) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/** Extra stretch on each side of an event window that its dips are fitted over, seconds. */
export const FIT_MARGIN_SECONDS = 1;

/**
 * Fits the dips of one geophone over an event window (see `../dip-fit.ts`), with
 * {@link FIT_MARGIN_SECONDS} more on each side where the channel has it without a gap,
 * so a dip near the window's edge has room to be fitted.
 *
 * @returns Deflection, µm, one value per sample of the window; `null` when no dip fits.
 */
function eventDeflection(channel: ProcessedChannel, lo: number, hi: number, fs: number): Float64Array | null {
    const extra = Math.round(FIT_MARGIN_SECONDS * fs);
    let from = Math.max(0, lo - extra);
    let to = Math.min(channel.values.length, hi + extra);
    for (const gap of channel.gaps) {
        if (gap > from && gap <= lo) from = gap;
        if (gap >= hi && gap < to) to = gap;
    }
    const fit = fitDips(channel.values.subarray(from, to), dipChain(channel.geophone!, fs, channel.plan));
    return fit ? fit.curve.slice(lo - from, hi - from) : null;
}

/**
 * Cuts each event's window out of every channel and fits the geophones' dips.
 *
 * @param channels - Processed channels.
 * @param stretches - From {@link detectEvents}.
 * @param fs - Sample rate, Hz.
 * @returns The events that pass the peak floor, numbered from 1.
 */
export function buildEvents(channels: ProcessedChannel[], stretches: [number, number][], fs: number): DetectedEvent[] {
    const events: DetectedEvent[] = [];
    const anyGeophone = channels.some((channel) => channel.geophone);
    for (const [loudStartMs, loudEndMs] of stretches) {
        const fromMs = loudStartMs - EVENT_BEFORE_SECONDS * 1000;
        const toMs = loudEndMs + EVENT_AFTER_SECONDS * 1000;
        const parts: EventChannel[] = [];
        const peaks: number[] = [];
        for (const channel of channels) {
            const lo = lowerBound(channel.times, fromMs);
            const hi = lowerBound(channel.times, toMs + 1e-6);
            if (hi <= lo) continue;
            const window = channel.values.subarray(lo, hi);
            let finite = false;
            for (let i = 0; i < window.length && !finite; i++) finite = Number.isFinite(window[i]);
            const gapFree = !channel.gaps.some((gap) => gap > lo && gap < hi);
            const curve = channel.geophone && gapFree ? eventDeflection(channel, lo, hi, fs) : null;
            const peak = finite ? peakOf(window) : null;
            if (channel.geophone && gapFree && peak !== null) peaks.push(peak);
            parts.push({
                channel: channel.row.channel,
                lo,
                hi,
                peak,
                deflection: curve,
                peakDeflection: curve ? peakOf(curve) : null
            });
        }
        if (parts.length === 0) continue;
        if (anyGeophone) {
            if (peaks.length === 0) continue;
            peaks.sort((a, b) => a - b);
            const median = peaks.length % 2 ? peaks[peaks.length >> 1] : (peaks[(peaks.length >> 1) - 1] + peaks[peaks.length >> 1]) / 2;
            if (median < EVENT_MIN_PEAK_MM_S) continue;
        }
        events.push({ n: events.length + 1, loudStartMs, loudEndMs, fromMs, toMs, channels: parts });
    }
    return events;
}

/**
 * Tells whether a channel's loud stretches are needed: geophones detect events; a
 * source without any uses every channel.
 *
 * @param row - The channel's row.
 * @param rows - Every row being processed.
 */
export function detects(row: ChannelConfig, rows: ChannelConfig[]): boolean {
    return geophoneResponse(row) !== null || !rows.some((other) => geophoneResponse(other) !== null);
}

/**
 * Finds the events of processed channels.
 *
 * @param channels - From {@link processChannel}, with `detect` from {@link detects}.
 * @param fs - Sample rate, Hz.
 */
export function eventsOf(channels: ProcessedChannel[], fs: number): DetectedEvent[] {
    const rows = channels.map((channel) => channel.row);
    const detectors = channels.filter((channel) => detects(channel.row, rows));
    return buildEvents(channels, detectEvents(detectors.map((channel) => channel.loud)), fs);
}

/**
 * Processes every channel of an export and finds its events.
 *
 * @param samples - Channels read from the CSV. Their arrays are reused.
 * @param rows - Rows of the config (`channelsOf`); a channel without a row is left out.
 * @param configHz - `scan_rate_hz` of the config.
 */
export function processAll(samples: ChannelSamples[], rows: ChannelConfig[], configHz: number): Processed {
    const rate = resolveRate(configHz, samples);
    const used = rows.filter((row) => samples.some((entry) => entry.channel === row.channel));
    const channels = used.map((row) =>
        processChannel(samples.find((entry) => entry.channel === row.channel)!, row, rate.fs, detects(row, used))
    );
    return { rate, channels, events: eventsOf(channels, rate.fs) };
}

/** The frequency a processed geophone was corrected down to, Hz; `null` when it was not corrected. */
export function correctedDownTo(channel: ProcessedChannel): number | null {
    return channel.geophone && channel.corrected ? correctionFloorHz(channel.geophone.f0) : null;
}
