/**
 * Deflection of a geophone channel, by fitting dips through the geophone's response.
 *
 * A geophone measures velocity only above its natural frequency. Undoing its response
 * and integrating loses most of a dip unless the correction reaches far below 10 Hz,
 * and there slow electrical noise swamps it. Instead, for every pulse in a window, a
 * dip shape is passed forwards through the same chain as the data (the geophone, the
 * channel's high-/low-pass and the live response correction), and its depth, position
 * and width are fitted to what was measured. Depth is linear and solved in closed form;
 * the rest is a grid search refined by Nelder–Mead. A fit counts only when it explains
 * the pulse well ({@link ACCEPT_RESIDUAL}); a window without any counted fit has no
 * deflection.
 *
 * Two shapes cover what has been measured: {@link DipShape} `pulse` (a fast drop and a
 * smooth recovery: an FWD impact) and `gauss` (a symmetric dip: a rolling wheel). The
 * better fit wins. Depth is the one thing the geophone cannot pin down exactly: it sees
 * the sharp bottom of a dip, not its slow sides, so a shape with slower sides would give
 * a deeper dip. The reference analysis is `geophone/fit-viewer` (`dip-fit.js`), which this
 * reproduces.
 *
 * Pure: no Svelte, no I/O.
 *
 * @module
 */
import { FLOOR_DAMPING, responseCorrection } from './derive';
import { butterworth, MAX_CUTOFF_FRACTION } from './filters';

/** Shapes a dip is fitted with. */
export type DipShape = 'pulse' | 'gauss';

/** A fit counts when the rms of its misfit is at most this share of the signal's rms over the fitted stretch. */
export const ACCEPT_RESIDUAL = 0.7;
/** A pulse is fitted when its smoothed size is above this many times the window's robust noise level. */
export const PULSE_SIGMAS = 6;
/** Pulses closer than this are one, seconds. */
export const PULSE_SEPARATION_S = 0.5;
/** Most pulses fitted per window, largest first. */
export const MAX_DIPS = 6;
/** Data faster than this is averaged down to it before fitting, Hz. Dips have no content near it. */
export const FIT_RATE_HZ = 2000;
/** Stretch fitted around a pulse, seconds before and after its onset (pulse) or centre (gauss). */
export const FIT_WINDOW_S: Record<DipShape, [number, number]> = { pulse: [0.05, 0.3], gauss: [0.8, 0.8] };
/** Pulses whose fitted stretch comes closer than this to either end of the window are not fitted, s. */
export const EDGE_S = 0.05;
/** A pulse fit this good is not tried as a Gaussian too. */
const GOOD_PULSE_RESIDUAL = 0.45;
/**
 * Mains frequency, Hz. Its harmonics below 0.45 × the rate, an offset and a slope are
 * fitted along with each dip, so hum and drift that the channel's filters left in do
 * not count against the fit.
 */
export const MAINS_HZ = 60;
/**
 * Data and models are compared after the same zero-phase low-pass at this frequency,
 * Hz: dips have their content below it, and the noise above it would otherwise count
 * against every fit.
 */
export const JUDGE_LOWPASS_HZ = 50;

/** What the data went through, so a model dip can go through the same. */
export interface DipChain {
    /** Sample rate of the data, Hz. */
    fs: number;
    /** Natural frequency (Hz) and damping of the geophone. */
    f0: number;
    damping: number;
    /** Frequency the live response correction went down to, Hz, or `null` when it did not run. */
    correctionFloorHz: number | null;
    /** The channel's causal high-pass and low-pass cutoffs, Hz, or 0 when off. */
    highpassHz: number;
    lowpassHz: number;
}

/** One fitted dip. Times are seconds from the window's first sample. */
export interface Dip {
    shape: DipShape;
    /** Onset (pulse) or centre (gauss), s. */
    at: number;
    /** Rise to the deepest point (pulse) or standard deviation (gauss), s. */
    width: number;
    /** Sharpness of a pulse; 0 for a Gaussian. */
    k: number;
    /** Depth, µm, in the data's sign convention: the dip is `−depth` in the deflection curve. */
    depth: number;
    /** Rms of the misfit over the fitted stretch, as a share of the signal's rms there. */
    residual: number;
}

/** The deflection of a window. */
export interface DipFitResult {
    /** Deflection, µm, one value per input sample: the sum of the counted dips. */
    curve: Float64Array;
    /** The counted dips, in time order. */
    dips: Dip[];
    /** Largest absolute depth, µm. */
    peak: number;
}

type Section = [number, number, number, number, number]; // b0 b1 b2 a1 a2

/**
 * Orthonormal basis (Gram–Schmidt) of what is fitted along with a dip over samples
 * first..last: offset, slope, and a sine and cosine of each mains harmonic below
 * 0.45 × fs. Each vector has one entry per sample of the stretch.
 */
function nuisanceBasis(first: number, last: number, fs: number): Float64Array[] {
    const n = last - first + 1;
    const raw: Float64Array[] = [new Float64Array(n).fill(1), Float64Array.from({ length: n }, (_, i) => i / n - 0.5)];
    for (let f = MAINS_HZ; f < MAX_CUTOFF_FRACTION * fs; f += MAINS_HZ) {
        const w = (2 * Math.PI * f) / fs;
        raw.push(Float64Array.from({ length: n }, (_, i) => Math.sin(w * (first + i))));
        raw.push(Float64Array.from({ length: n }, (_, i) => Math.cos(w * (first + i))));
    }
    const basis: Float64Array[] = [];
    for (const v of raw) {
        for (const q of basis) {
            let dot = 0;
            for (let i = 0; i < n; i++) dot += v[i] * q[i];
            for (let i = 0; i < n; i++) v[i] -= dot * q[i];
        }
        let norm = 0;
        for (let i = 0; i < n; i++) norm += v[i] * v[i];
        norm = Math.sqrt(norm);
        if (norm < 1e-9) continue;
        for (let i = 0; i < n; i++) v[i] /= norm;
        basis.push(v);
    }
    return basis;
}

/** Removes the part of v along each basis vector, in place; returns v. */
function project(v: Float64Array, basis: Float64Array[]): Float64Array {
    for (const q of basis) {
        let dot = 0;
        for (let i = 0; i < v.length; i++) dot += v[i] * q[i];
        for (let i = 0; i < v.length; i++) v[i] -= dot * q[i];
    }
    return v;
}

/** Unit dip of a shape at times t (positive = down). */
function unitDip(shape: DipShape, t: number, at: number, width: number, k: number): number {
    if (shape === 'gauss') return Math.exp(-0.5 * ((t - at) / width) ** 2);
    if (t <= at) return 0;
    const u = (t - at) / width;
    return Math.pow(u, k) * Math.exp(k * (1 - u));
}

/** The geophone `s² / (s² + 2ζω s + ω²)` by the bilinear transform (not pre-warped, as `scipy.signal.bilinear`). */
function geophoneSection(fs: number, f0: number, damping: number): Section {
    const k = 2 * fs;
    const w = 2 * Math.PI * f0;
    const a0 = k * k + 2 * damping * w * k + w * w;
    return [(k * k) / a0, (-2 * k * k) / a0, (k * k) / a0, (2 * w * w - 2 * k * k) / a0, (k * k - 2 * damping * w * k + w * w) / a0];
}

/** The sections a model dip's velocity goes through, at the fitting rate. */
function chainSections(chain: DipChain, fs: number): Section[] {
    const sections: Section[] = [geophoneSection(fs, chain.f0, chain.damping)];
    const add = (c: { b0: number; b1: number; b2: number; a1: number; a2: number }) => sections.push([c.b0, c.b1, c.b2, c.a1, c.a2]);
    if (chain.highpassHz > 0 && chain.highpassHz < MAX_CUTOFF_FRACTION * fs) add(butterworth('highpass', chain.highpassHz, fs));
    if (chain.lowpassHz > 0 && chain.lowpassHz < MAX_CUTOFF_FRACTION * fs) add(butterworth('lowpass', chain.lowpassHz, fs));
    if (chain.correctionFloorHz !== null) add(responseCorrection(fs, chain.f0, chain.damping, chain.correctionFloorHz, FLOOR_DAMPING));
    return sections;
}

/** Runs the sections over x from rest, in place. */
function filterInPlace(sections: Section[], x: Float64Array): void {
    for (const [b0, b1, b2, a1, a2] of sections) {
        let z1 = 0;
        let z2 = 0;
        for (let i = 0; i < x.length; i++) {
            const xi = x[i];
            const y = b0 * xi + z1;
            z1 = b1 * xi - a1 * y + z2;
            z2 = b2 * xi - a2 * y;
            x[i] = y;
        }
    }
}

/** Runs a section forwards then backwards over x, in place, each pass starting at rest on its first value. */
function zeroPhaseInPlace(section: Section, x: Float64Array): void {
    const [b0, b1, b2, a1, a2] = section;
    const pass = (from: number, to: number, step: number) => {
        const x0 = x[from];
        const y0 = (x0 * (b0 + b1 + b2)) / (1 + a1 + a2);
        let z2 = b2 * x0 - a2 * y0;
        let z1 = b1 * x0 - a1 * y0 + z2;
        for (let i = from; i !== to; i += step) {
            const xi = x[i];
            const y = b0 * xi + z1;
            z1 = b1 * xi - a1 * y + z2;
            z2 = b2 * xi - a2 * y;
            x[i] = y;
        }
    };
    pass(0, x.length, 1);
    pass(x.length - 1, -1, -1);
}

/** The judging low-pass at a rate, or `null` when the rate is too low for it. */
function judgeSection(fs: number): Section | null {
    if (!(JUDGE_LOWPASS_HZ < MAX_CUTOFF_FRACTION * fs)) return null;
    const c = butterworth('lowpass', JUDGE_LOWPASS_HZ, fs);
    return [c.b0, c.b1, c.b2, c.a1, c.a2];
}

/** Minimises f over a box with Nelder–Mead; points are clamped into [lo, hi]. */
function nelderMead(f: (x: number[]) => number, x0: number[], lo: number[], hi: number[], step: number[], iterations = 160): number[] {
    const clamp = (x: number[]) => x.map((v, i) => Math.min(hi[i], Math.max(lo[i], v)));
    const n = x0.length;
    let points = [clamp(x0)];
    for (let i = 0; i < n; i++) {
        const x = x0.slice();
        x[i] += step[i];
        points.push(clamp(x));
    }
    let values = points.map(f);
    for (let it = 0; it < iterations; it++) {
        const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
        points = order.map((i) => points[i]);
        values = order.map((i) => values[i]);
        const centroid = new Array<number>(n).fill(0);
        for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) centroid[j] += points[i][j] / n;
        const towards = (a: number[], t: number) => clamp(centroid.map((c, j) => c + t * (a[j] - c)));
        const reflected = towards(points[n], -1);
        const fr = f(reflected);
        if (fr < values[0]) {
            const expanded = towards(points[n], -2);
            const fe = f(expanded);
            [points[n], values[n]] = fe < fr ? [expanded, fe] : [reflected, fr];
        } else if (fr < values[n - 1]) {
            [points[n], values[n]] = [reflected, fr];
        } else {
            const contracted = towards(points[n], 0.5);
            const fc = f(contracted);
            if (fc < values[n]) [points[n], values[n]] = [contracted, fc];
            else
                for (let i = 1; i <= n; i++) {
                    points[i] = clamp(points[i].map((v, j) => points[0][j] + 0.5 * (v - points[0][j])));
                    values[i] = f(points[i]);
                }
        }
        if (Math.abs(values[n] - values[0]) <= 1e-10 * (Math.abs(values[0]) + 1e-30)) break;
    }
    return points[values.indexOf(Math.min(...values))];
}

/**
 * Fits one dip of a shape to y (µm/s) around a guess.
 *
 * @param y - The signal at rate `fs`, µm/s.
 * @param fs - Its rate, Hz.
 * @param sections - From {@link chainSections} at `fs`.
 * @param judge - From {@link judgeSection}: applied to each model, as it was to `y`.
 * @param shape - Shape to fit.
 * @param guess - Expected onset (pulse) or centre (gauss), s from the first sample.
 * @returns The dip, or `null` when the fitted stretch does not lie {@link EDGE_S} inside the signal.
 */
function fitOne(y: Float64Array, fs: number, sections: Section[], judge: Section | null, shape: DipShape, guess: number): Dip | null {
    const [before, after] = FIT_WINDOW_S[shape];
    const first = Math.ceil((guess - before) * fs);
    const last = Math.floor((guess + after) * fs);
    // The whole stretch must be inside the signal, clear of where the filters start up.
    const margin = Math.round(EDGE_S * fs);
    if (first < margin || last > y.length - 1 - margin) return null;
    // The model is worked out on a stretch that starts before the fitted one, so a
    // Gaussian's early side and the filters' start-up are in it.
    const from = Math.max(0, first - Math.round((shape === 'gauss' ? 0.6 : 0.1) * fs));
    const count = last - from + 1;
    const model = new Float64Array(count);
    // Offset, slope and hum are fitted along with the dip: they are projected out of the
    // signal here and out of each model below, which is the same least-squares fit.
    const basis = nuisanceBasis(first, last, fs);
    const target = project(y.slice(first, last + 1), basis);
    let yy = 0;
    for (let i = 0; i < target.length; i++) yy += target[i] * target[i];
    if (!(yy > 0)) return null;
    const along = new Float64Array(basis.length);

    const dip = new Float64Array(count);
    const solve = (at: number, width: number, k: number) => {
        // Velocity of the unit dip (deflection −dip, µm; central differences), then through the chain.
        for (let i = 0; i < count; i++) dip[i] = -unitDip(shape, (from + i) / fs, at, width, k);
        model[0] = (dip[1] - dip[0]) * fs;
        for (let i = 1; i < count - 1; i++) model[i] = ((dip[i + 1] - dip[i - 1]) * fs) / 2;
        model[count - 1] = (dip[count - 1] - dip[count - 2]) * fs;
        filterInPlace(sections, model);
        if (judge) zeroPhaseInPlace(judge, model);
        // b·y⊥ and |b⊥|² = |b|² − Σ (q·b)², with b the model over the fitted stretch.
        let by = 0;
        let bb = 0;
        along.fill(0);
        for (let i = first; i <= last; i++) {
            const b = model[i - from];
            by += b * target[i - first];
            bb += b * b;
            for (let j = 0; j < basis.length; j++) along[j] += b * basis[j][i - first];
        }
        for (let j = 0; j < basis.length; j++) bb -= along[j] * along[j];
        const depth = bb > 0 ? by / bb : 0;
        return { depth, cost: yy - (bb > 0 ? (by * by) / bb : 0) };
    };

    let best: { x: number[]; cost: number } | null = null;
    const consider = (x: number[]) => {
        const cost = shape === 'pulse' ? solve(x[0], x[1], x[2]).cost : solve(x[0], x[1], 0).cost;
        if (!best || cost < best.cost) best = { x, cost };
    };
    if (shape === 'pulse') {
        for (const d of [-0.01, -0.003]) for (const rise of [0.012, 0.02, 0.03]) for (const k of [1.5, 3]) consider([guess + d, rise, k]);
    } else {
        for (let i = 0; i < 25; i++) for (const width of [0.02, 0.035, 0.05, 0.07, 0.1, 0.15, 0.25, 0.4]) consider([guess - 0.24 + 0.02 * i, width]);
    }
    const start = best!.x;
    const x =
        shape === 'pulse'
            ? nelderMead((p) => solve(p[0], p[1], p[2]).cost, start, [guess - 0.04, 0.003, 0.5], [guess + 0.03, 0.15, 20], [0.002, 0.003, 0.5])
            : nelderMead((p) => solve(p[0], p[1], 0).cost, start, [guess - 0.3, 0.01], [guess + 0.3, 0.6], [0.01, 0.01]);
    const k = shape === 'pulse' ? x[2] : 0;
    const { depth, cost } = solve(x[0], x[1], k);
    return { shape, at: x[0], width: x[1], k, depth, residual: Math.sqrt(Math.max(cost, 0) / yy) };
}

/** Averages blocks of `factor` samples. */
function decimate(values: ArrayLike<number>, factor: number): Float64Array {
    if (factor === 1) return Float64Array.from(values);
    const out = new Float64Array(Math.floor(values.length / factor));
    for (let i = 0; i < out.length; i++) {
        let sum = 0;
        for (let j = 0; j < factor; j++) sum += values[i * factor + j];
        out[i] = sum / factor;
    }
    return out;
}

/** Pulses: peaks of the smoothed size above {@link PULSE_SIGMAS} times the robust noise level, largest first. */
function findPulses(y: Float64Array, fs: number): { peak: number; onset: number }[] {
    const n = y.length;
    const sorted = Float64Array.from(y).sort();
    const median = sorted[n >> 1];
    const deviations = Float64Array.from(y, (v) => Math.abs(v - median)).sort();
    const sigma = 1.4826 * deviations[n >> 1];
    const half = Math.max(1, Math.round(0.005 * fs));
    const smooth = new Float64Array(n);
    let sum = 0;
    for (let i = 0; i < n + half; i++) {
        if (i < n) sum += Math.abs(y[i] - median);
        if (i >= 2 * half + 1) sum -= Math.abs(y[i - 2 * half - 1] - median);
        if (i >= half) smooth[i - half] = sum / (2 * half + 1);
    }
    const threshold = PULSE_SIGMAS * sigma * 0.8;
    const separation = Math.round(PULSE_SEPARATION_S * fs);
    const candidates: number[] = [];
    for (let i = 1; i < n - 1; i++) if (smooth[i] > threshold && smooth[i] >= smooth[i - 1] && smooth[i] > smooth[i + 1]) candidates.push(i);
    candidates.sort((a, b) => smooth[b] - smooth[a]);
    const kept: number[] = [];
    for (const i of candidates) {
        if (kept.length >= MAX_DIPS) break;
        if (kept.every((j) => Math.abs(i - j) >= separation)) kept.push(i);
    }
    return kept.map((peak) => {
        let onset = Math.max(0, peak - Math.round(0.1 * fs));
        while (onset < peak && smooth[onset] <= 0.1 * smooth[peak]) onset++;
        return { peak: peak / fs, onset: onset / fs };
    });
}

/**
 * Fits the dips of one window of a geophone channel.
 *
 * @param values - The channel's values over the window, mm/s, evenly sampled, as shown
 *   (filtered and response-corrected).
 * @param chain - What the values went through.
 * @returns The deflection, or `null` when a value is missing, the window is shorter
 *   than 0.2 s or no pulse fits a dip.
 */
export function fitDips(values: ArrayLike<number>, chain: DipChain): DipFitResult | null {
    const { fs } = chain;
    if (!(fs > 0) || values.length < 0.2 * fs) return null;
    for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i])) return null;
    const factor = Math.max(1, Math.floor(fs / FIT_RATE_HZ));
    const rate = fs / factor;
    const y = decimate(values, factor);
    for (let i = 0; i < y.length; i++) y[i] *= 1000; // mm/s → µm/s
    // Block averaging delays by half a block; the dip times are moved back to the input's samples.
    const delay = (factor - 1) / 2 / fs;
    const sections = chainSections(chain, rate);
    const judge = judgeSection(rate);
    const judged = Float64Array.from(y);
    if (judge) zeroPhaseInPlace(judge, judged);
    const dips: Dip[] = [];
    for (const pulse of findPulses(y, rate)) {
        const asPulse = fitOne(judged, rate, sections, judge, 'pulse', pulse.onset);
        let fit = asPulse;
        if (!asPulse || asPulse.residual > GOOD_PULSE_RESIDUAL) {
            const asGauss = fitOne(judged, rate, sections, judge, 'gauss', pulse.peak);
            if (asGauss && (!fit || asGauss.residual < fit.residual)) fit = asGauss;
        }
        if (fit && fit.residual <= ACCEPT_RESIDUAL && fit.depth !== 0) dips.push({ ...fit, at: fit.at + delay });
    }
    if (dips.length === 0) return null;
    dips.sort((a, b) => a.at - b.at);
    const curve = new Float64Array(values.length);
    for (const dip of dips) for (let i = 0; i < curve.length; i++) curve[i] -= dip.depth * unitDip(dip.shape, i / fs, dip.at, dip.width, dip.k);
    return { curve, dips, peak: Math.max(...dips.map((dip) => Math.abs(dip.depth))) };
}
