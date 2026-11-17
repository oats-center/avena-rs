/**
 * A synthetic export for the bundle tests: two geophones that see four FWD-like dips
 * of known depth, and one voltage channel, as the exporter's CSV.
 *
 * The geophone model and the expected ground velocity are computed here on their own
 * (second-order sections by the bilinear transform), not with `derive.ts`.
 *
 * @module
 */
import { normalizeLabJackConfig, type LabJackConfig } from '../labjack-config';

export const FS = 1000;
export const SECONDS = 50;
export const START_MS = Date.UTC(2026, 10, 12, 17, 27, 12);
/** Dip onsets, seconds from the start, and their depth on G1, µm. */
export const PULSES = [
    { at: 5, depth: 60 },
    { at: 17, depth: 90 },
    { at: 29, depth: 75 },
    { at: 41, depth: 45 }
];
/** Rise time (s) and sharpness of every dip: `−depth · u^k e^{k(1−u)}`, `u = (t − onset) / rise`. */
const RISE_S = 0.017;
const SHARPNESS = 2.5;
/** G2 sees the same pulses at this share of G1's size. */
export const G2_SHARE = 0.6;
/** mm/s per volt of a 28.4 V per m/s geophone. */
export const SLOPE = 1000 / 28.4;

export const config: LabJackConfig = normalizeLabJackConfig({
    labjack_name: 'APT box 1',
    asset_number: 1456,
    site_id: 'apt',
    box_id: 'apt-box',
    source_id: 'apt-lj1',
    sensor_settings: {
        scan_rate_hz: FS,
        gains: 1,
        channels_enabled: [0, 1, 2],
        data_formats: ['geophone', 'geophone', 'voltage'],
        calibrations: {
            '0': { type: 'linear', a: SLOPE, b: 0, unit: 'mm/s', f0: 10, damping: 0.7 },
            '1': { type: 'linear', a: SLOPE, b: 0, unit: 'mm/s', f0: 10, damping: 0.7 },
            '2': { type: 'identity' }
        },
        filters: { '1': { highpass_hz: 1 } },
        channel_names: { '0': 'G1', '1': 'G2', '2': 'Supply' }
    }
})!;

/** Deterministic noise in [-1, 1). */
function noise(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
    };
}

/** `s² / (s² + 2ζω s + ω²)` at `f` Hz applied to a signal: a geophone, or the corrected response. */
export function secondOrderHighpass(x: Float64Array, f: number, damping: number): Float64Array {
    const k = 2 * FS;
    const w = k * Math.tan((Math.PI * f) / FS);
    const a0 = k * k + 2 * damping * w * k + w * w;
    const a1 = (2 * w * w - 2 * k * k) / a0;
    const a2 = (k * k - 2 * damping * w * k + w * w) / a0;
    const b = (k * k) / a0;
    const y = new Float64Array(x.length);
    for (let i = 0; i < x.length; i++) {
        y[i] = b * (x[i] - 2 * (x[i - 1] ?? 0) + (x[i - 2] ?? 0)) - a1 * (y[i - 1] ?? 0) - a2 * (y[i - 2] ?? 0);
    }
    return y;
}

/** Ground deflection under G1 at time t (s from the start), µm, down negative. */
function groundDeflection(t: number, scale: number): number {
    let d = 0;
    for (const pulse of PULSES) {
        const u = (t - pulse.at) / RISE_S;
        if (u > 0 && u < 100) d -= scale * pulse.depth * Math.pow(u, SHARPNESS) * Math.exp(SHARPNESS * (1 - u));
    }
    return d;
}

/** True ground velocity under G1, mm/s: the derivative of the deflection. */
export function groundVelocity(scale: number = 1): Float64Array {
    return Float64Array.from(
        { length: FS * SECONDS },
        (_, i) => ((groundDeflection((i + 0.5) / FS, scale) - groundDeflection((i - 0.5) / FS, scale)) * FS) / 1000
    );
}

/** What the bundle should show for G1: the ground velocity as an 8 Hz geophone would see it. */
export function expectedVelocity(scale: number = 1): Float64Array {
    return secondOrderHighpass(groundVelocity(scale), 8, 0.7);
}

/** Peak absolute velocity (mm/s) of each pulse in a velocity trace, and its true depth (µm). */
export function pulsePeaks(velocity: Float64Array): { velocity: number; deflection: number }[] {
    return PULSES.map((pulse) => {
        let peak = 0;
        for (let i = pulse.at * FS - 100; i < pulse.at * FS + 1500; i++) peak = Math.max(peak, Math.abs(velocity[i]));
        return { velocity: peak, deflection: pulse.depth };
    });
}

/** A time as chrono's `to_rfc3339` writes it: no fraction for whole seconds, else milliseconds. */
function stamp(ms: number): string {
    const iso = new Date(ms).toISOString();
    return `${iso.slice(0, 19)}${ms % 1000 === 0 ? '' : iso.slice(19, 23)}+00:00`;
}

/**
 * The export as the exporter's CSV.
 *
 * G2 misses 50 samples in a quiet stretch (10.00 to 10.05 s), and the voltage channel
 * starts 1 s late and ends 2 s early, so the channels differ in length.
 *
 * @param pulses - False for noise only.
 * @returns The CSV and the number of rows of each channel.
 */
export function syntheticCsv(pulses: boolean = true): { csv: string; rows: number[] } {
    const count = FS * SECONDS;
    const lines = ['timestamp,channel,raw_value,calibrated_value,calibration_id\n'];
    const rows: number[] = [];
    [1, G2_SHARE].forEach((share, channel) => {
        const seen = secondOrderHighpass(pulses ? groundVelocity(share) : new Float64Array(count), 10, 0.7);
        const random = noise(channel + 1);
        let kept = 0;
        for (let i = 0; i < count; i++) {
            const volts = seen[i] / SLOPE + 1e-4 * random();
            if (channel === 1 && i >= 10 * FS && i < 10 * FS + 50) continue;
            lines.push(`${stamp(START_MS + i)},ch0${channel},${volts},${volts * SLOPE},linear\n`);
            kept++;
        }
        rows.push(kept);
    });
    let kept = 0;
    for (let i = FS; i < count - 2 * FS; i++) {
        const volts = 2.5 + 0.5 * Math.sin((2 * Math.PI * 0.2 * i) / FS);
        lines.push(`${stamp(START_MS + i)},ch02,${volts},${volts},identity\n`);
        kept++;
    }
    rows.push(kept);
    return { csv: lines.join(''), rows };
}

/** Cuts bytes into chunks of awkward, repeating sizes (1 byte to 64 KB), so lines are split anywhere. */
export function awkwardChunks(bytes: Uint8Array): Uint8Array[] {
    const sizes = [1, 7, 4099, 13, 65536, 3, 29, 1021];
    const chunks: Uint8Array[] = [];
    for (let at = 0, k = 0; at < bytes.length; k++) {
        const size = sizes[k % sizes.length];
        chunks.push(bytes.subarray(at, at + size));
        at += size;
    }
    return chunks;
}

/**
 * Loads a Node built-in in a test. The project has no Node type definitions, so the
 * module comes back untyped.
 *
 * @param name - E.g. `node:fs`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function nodeModule(name: string): Promise<any> {
    return import(/* @vite-ignore */ name);
}

/** Reads an environment variable of the test run. */
export function env(name: string): string | undefined {
    return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
}
