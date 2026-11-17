/**
 * Synthetic geophone captures for the dip-fit tests: a known ground deflection as the
 * plot would show it. The geophone is modelled here on its own (pre-warped bilinear
 * transform), not with `dip-fit.ts`.
 *
 * @module
 */
import { ResponseFilter, responseCorrection } from './derive';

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

/**
 * What the plot shows for a ground deflection (µm, down negative): velocity through a
 * 10 Hz geophone (computed here on its own, pre-warped bilinear transform), then the
 * live response correction to 8 Hz, plus offset, 60 Hz hum and white noise, in mm/s.
 */
export function shown(deflectionUm: (t: number) => number, fs: number, seconds: number, extra = { offset: 0.3, hum: 0.05, noise: 0.01 }): Float64Array {
    const n = Math.round(fs * seconds);
    const k = 2 * fs;
    const w = k * Math.tan((Math.PI * 10) / fs);
    const a0 = k * k + 2 * 0.7 * w * k + w * w;
    const [b, a1, a2] = [(k * k) / a0, (2 * w * w - 2 * k * k) / a0, (k * k - 2 * 0.7 * w * k + w * w) / a0];
    const velocity = Float64Array.from({ length: n }, (_, i) => ((deflectionUm((i + 1) / fs) - deflectionUm((i - 1) / fs)) * fs) / 2 / 1000);
    const seen = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        seen[i] = b * (velocity[i] - 2 * (velocity[i - 1] ?? 0) + (velocity[i - 2] ?? 0)) - a1 * (seen[i - 1] ?? 0) - a2 * (seen[i - 2] ?? 0);
    }
    const random = noise(3);
    const correction = new ResponseFilter(responseCorrection(fs, 10, 0.7, 8, 0.7));
    correction.reset(extra.offset);
    return seen.map((v, i) => correction.process(v + extra.offset + extra.hum * Math.sin(2 * Math.PI * 60 * (i / fs) + 0.3) + extra.noise * random()));
}

/** A pulse-shaped dip (fast drop, smooth recovery), µm, down negative. */
export const pulse = (depth: number, onset: number, rise: number, k: number) => (t: number) =>
    t <= onset ? 0 : -depth * Math.pow((t - onset) / rise, k) * Math.exp(k * (1 - (t - onset) / rise));
/** A Gaussian dip, µm, down negative. */
export const gauss = (depth: number, centre: number, width: number) => (t: number) => -depth * Math.exp(-0.5 * ((t - centre) / width) ** 2);
