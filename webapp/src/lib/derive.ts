/**
 * Quantities derived from a geophone's velocity signal: the response correction that
 * flattens its low-frequency roll-off, and the deflection (displacement) of a window.
 *
 * A geophone measures ground velocity only above its natural frequency `f0`. Its
 * response is `H(s) = s² / (s² + 2ζω0 s + ω0²)` with `ω0 = 2π f0`. Multiplying by
 *
 *     C(s) = (s² + 2ζω0 s + ω0²) / (s² + 2ζ1ω1 s + ω1²),    ω1 = 2π floorHz,
 *
 * turns it into the response of a geophone with natural frequency `floorHz`: flat
 * velocity down to `floorHz`. The gain below `floorHz` is `(f0 / floorHz)²`, for noise
 * as much as for ground motion, so the floor is not set far below `f0`.
 *
 * A port of `response_correction` and `deflection` in the accepted Python cleaning
 * script (`clean_geophones.py`), with the same constants. Pure: no Svelte, no I/O.
 *
 * @module
 */

/** Natural frequency used for a geophone whose calibration stores none, Hz. */
export const DEFAULT_F0_HZ = 10;
/** Damping ratio used for a geophone whose calibration stores none. */
export const DEFAULT_DAMPING = 0.7;
/** Frequency down to which the response is corrected, Hz. */
export const FLOOR_HZ = 8;
/** Damping ratio of the corrected response. */
export const FLOOR_DAMPING = 0.7;
/** Quiet stretch at each end of a window that the deflection baseline is fitted to, seconds. */
export const BASE_SECONDS = 0.4;

/** Coefficients of one biquad, normalised so that `a0 = 1`. */
export interface ResponseCoefficients {
    b0: number;
    b1: number;
    b2: number;
    a1: number;
    a2: number;
}

/**
 * Coefficients of the response correction at one sample rate.
 *
 * `C(s)` is converted with the bilinear transform (`s = 2·fs·(z − 1)/(z + 1)`), with
 * both corner frequencies pre-warped (`ω = 2·fs·tan(π f / fs)`) so they land exactly at
 * `f0` and `floorHz`. Apply forwards only (causal), so the corrected trace keeps the
 * phase of real ground motion.
 *
 * @param fs - Sample rate, Hz.
 * @param f0 - Natural frequency of the geophone, Hz.
 * @param damping - Damping ratio of the geophone.
 * @param floorHz - Frequency the response is corrected down to, Hz.
 * @param floorDamping - Damping ratio of the corrected response.
 * @returns The biquad, the same numbers as `scipy.signal.bilinear` gives.
 */
export function responseCorrection(
    fs: number,
    f0: number,
    damping: number,
    floorHz: number = FLOOR_HZ,
    floorDamping: number = FLOOR_DAMPING
): ResponseCoefficients {
    const k = 2 * fs;
    const w0 = k * Math.tan((Math.PI * f0) / fs);
    const w1 = k * Math.tan((Math.PI * floorHz) / fs);
    // s² + p·s + q  →  (k² + p·k + q) + (2q − 2k²)·z⁻¹ + (k² − p·k + q)·z⁻²
    const section = (p: number, q: number) => [k * k + p * k + q, 2 * q - 2 * k * k, k * k - p * k + q];
    const [n0, n1, n2] = section(2 * damping * w0, w0 * w0);
    const [d0, d1, d2] = section(2 * floorDamping * w1, w1 * w1);
    return { b0: n0 / d0, b1: n1 / d0, b2: n2 / d0, a1: d1 / d0, a2: d2 / d0 };
}

/**
 * The response correction as a streaming filter: one sample in, one out, with the
 * state carried from call to call, so a signal can be fed in chunks of any size.
 *
 * Starts at rest (zero state), as `scipy.signal.lfilter` does. Call
 * {@link ResponseFilter.reset} at a gap or when the stream starts over. A non-finite
 * sample gives `NaN` and leaves the state alone.
 */
export class ResponseFilter {
    private z1 = 0;
    private z2 = 0;

    /**
     * @param c - From {@link responseCorrection}.
     */
    constructor(readonly c: ResponseCoefficients) {}

    /**
     * Forgets the state.
     *
     * @param settled - A value the signal is taken to have held for ever, so the
     *   output starts at its steady state instead of with a step. Default 0: at rest.
     */
    reset(settled: number = 0): void {
        const c = this.c;
        const y = (settled * (c.b0 + c.b1 + c.b2)) / (1 + c.a1 + c.a2);
        this.z2 = c.b2 * settled - c.a2 * y;
        this.z1 = c.b1 * settled - c.a1 * y + this.z2;
    }

    /**
     * Filters one sample (transposed direct form II).
     *
     * @param x - Velocity sample.
     * @returns The corrected sample.
     */
    process(x: number): number {
        if (!Number.isFinite(x)) return Number.NaN;
        const c = this.c;
        const y = c.b0 * x + this.z1;
        this.z1 = c.b1 * x - c.a1 * y + this.z2;
        this.z2 = c.b2 * x - c.a2 * y;
        return y;
    }
}

/**
 * Applies the response correction to a whole gap-free block, forwards, from rest.
 *
 * @param values - Velocity samples, in order, all finite.
 * @param c - From {@link responseCorrection}.
 * @returns One corrected sample per input.
 */
export function correctResponse(values: ArrayLike<number>, c: ResponseCoefficients): Float64Array {
    const filter = new ResponseFilter(c);
    const out = new Float64Array(values.length);
    for (let i = 0; i < values.length; i++) out[i] = filter.process(values[i]);
    return out;
}

/**
 * Integrates the velocity of one window to deflection.
 *
 * The running integral (cumulative trapezoid) drifts, because any small offset in the
 * velocity integrates to a ramp. The ground is taken to be at rest at both ends of the
 * window, so the straight line fitted (least squares) through the first and last
 * `baseSeconds` of the integral is removed.
 *
 * @param velocity - Velocity in mm/s over one window, evenly sampled.
 * @param fs - Sample rate, Hz.
 * @param baseSeconds - Length of the quiet stretch at each end, seconds.
 * @returns Deflection in µm, one value per sample; `null` when a sample is not finite
 *   or the window is shorter than `2 · baseSeconds`.
 */
export function deflection(
    velocity: ArrayLike<number>,
    fs: number,
    baseSeconds: number = BASE_SECONDS
): Float64Array | null {
    const count = velocity.length;
    // The small term keeps e.g. 0.4 × 2000 = 800.0000000000001 or 799.99… at 800.
    const base = Math.floor(baseSeconds * fs + 1e-9);
    if (!(fs > 0) || base < 1 || count < 2 * base) return null;
    for (let i = 0; i < count; i++) if (!Number.isFinite(velocity[i])) return null;

    const integral = new Float64Array(count);
    const half = 1 / (2 * fs);
    for (let i = 1; i < count; i++) integral[i] = integral[i - 1] + (velocity[i] + velocity[i - 1]) * half;

    // Least-squares line through the two ends, against the sample index.
    let sumX = 0;
    let sumY = 0;
    let sumXX = 0;
    let sumXY = 0;
    const add = (i: number) => {
        sumX += i;
        sumY += integral[i];
        sumXX += i * i;
        sumXY += i * integral[i];
    };
    for (let i = 0; i < base; i++) add(i);
    for (let i = count - base; i < count; i++) add(i);
    const n = 2 * base;
    const spread = n * sumXX - sumX * sumX;
    const slope = spread > 0 ? (n * sumXY - sumX * sumY) / spread : 0;
    const offset = (sumY - slope * sumX) / n;

    // mm → µm.
    for (let i = 0; i < count; i++) integral[i] = (integral[i] - (slope * i + offset)) * 1000;
    return integral;
}
