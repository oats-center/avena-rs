import { describe, expect, it } from 'vitest';
import { ResponseFilter, correctResponse, responseCorrection } from './derive';

/** Gain and phase of the analogue correction `C(j·2πf)`, straight from its formula. */
function analytic(f: number, f0: number, damping: number, floorHz: number, floorDamping: number) {
    const w = 2 * Math.PI * f;
    const w0 = 2 * Math.PI * f0;
    const w1 = 2 * Math.PI * floorHz;
    const num = { re: w0 * w0 - w * w, im: 2 * damping * w0 * w };
    const den = { re: w1 * w1 - w * w, im: 2 * floorDamping * w1 * w };
    return {
        gain: Math.hypot(num.re, num.im) / Math.hypot(den.re, den.im),
        phase: Math.atan2(num.im, num.re) - Math.atan2(den.im, den.re)
    };
}

/** Gain and phase of a filter at `f`, measured by running a sine through it. */
function measured(filter: ResponseFilter, f: number, fs: number) {
    const settle = Math.round(3 * fs);
    const periods = 20;
    const count = Math.round((periods * fs) / f);
    let inPhase = 0;
    let quadrature = 0;
    for (let i = 0; i < settle + count; i++) {
        const angle = (2 * Math.PI * f * i) / fs;
        const y = filter.process(Math.sin(angle));
        if (i < settle) continue;
        inPhase += y * Math.sin(angle);
        quadrature += y * Math.cos(angle);
    }
    return { gain: (2 * Math.hypot(inPhase, quadrature)) / count, phase: Math.atan2(quadrature, inPhase) };
}

describe('responseCorrection', () => {
    for (const fs of [500, 10_000]) {
        for (const f of [5, 10, 50]) {
            it(`matches the analytic response at ${f} Hz, fs ${fs}`, () => {
                const want = analytic(f, 10, 0.7, 8, 0.7);
                const got = measured(new ResponseFilter(responseCorrection(fs, 10, 0.7)), f, fs);
                // The bilinear transform bends the frequency axis between the two
                // pre-warped corners; at fs 500 that is the larger part of the tolerance.
                expect(got.gain / want.gain).toBeCloseTo(1, 2);
                expect(Math.abs(got.phase - want.phase)).toBeLessThan(0.01);
            });
        }
    }

    it('has gain (f0 / floor)² at 0 Hz and 1 at the Nyquist frequency', () => {
        const c = responseCorrection(10_000, 10, 0.7);
        // Pre-warping moves the ratio of the corners by a few parts in a million here.
        expect((c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2)).toBeCloseTo((10 / 8) ** 2, 4);
        expect((c.b0 - c.b1 + c.b2) / (1 - c.a1 + c.a2)).toBeCloseTo(1, 9);
    });

    it('gives the coefficients of scipy.signal.bilinear', () => {
        const reference: [number, number[]][] = [
            [500, [1.01777966789154, -1.8566209292335265, 0.853597630291465, -1.8592815543336874, 0.8687166730828441]],
            [2000, [1.004409683181979, -1.9646307549457502, 0.9611909770346665, -1.964805356275059, 0.965426058887337]],
            [10_000, [1.000880103815368, -1.9929552771517334, 0.9921145133438314, -1.9929623583828966, 0.9929875359280365]]
        ];
        for (const [fs, want] of reference) {
            const c = responseCorrection(fs, 10, 0.7);
            [c.b0, c.b1, c.b2, c.a1, c.a2].forEach((value, i) => expect(value).toBeCloseTo(want[i], 9));
        }
    });

    it('follows other geophone and floor parameters', () => {
        const fs = 1000;
        for (const f of [4.5, 2]) {
            const want = analytic(f, 4.5, 0.56, 2, 0.6);
            const got = measured(new ResponseFilter(responseCorrection(fs, 4.5, 0.56, 2, 0.6)), f, fs);
            expect(got.gain / want.gain).toBeCloseTo(1, 3);
            expect(got.phase).toBeCloseTo(want.phase, 3);
        }
    });

    it('is the identity when the floor is the geophone itself', () => {
        const c = responseCorrection(2000, 10, 0.7, 10, 0.7);
        expect(c.b0).toBeCloseTo(1, 12);
        expect(c.b1).toBeCloseTo(c.a1, 12);
        expect(c.b2).toBeCloseTo(c.a2, 12);
    });
});

describe('ResponseFilter', () => {
    const c = responseCorrection(2000, 10, 0.7);
    const signal = Array.from({ length: 900 }, (_, i) => Math.sin(i / 7) + 0.3 * Math.cos(i / 31));

    it('gives the same output in chunks as in one block', () => {
        const block = correctResponse(signal, c);
        const filter = new ResponseFilter(c);
        const chunked: number[] = [];
        for (let start = 0; start < signal.length; start += 37) {
            for (const x of signal.slice(start, start + 37)) chunked.push(filter.process(x));
        }
        expect(chunked).toEqual(Array.from(block));
    });

    it('obeys its difference equation from rest', () => {
        const y = correctResponse(signal, c);
        expect(y[0]).toBe(c.b0 * signal[0]);
        for (const n of [2, 100, 899]) {
            const direct = c.b0 * signal[n] + c.b1 * signal[n - 1] + c.b2 * signal[n - 2] - c.a1 * y[n - 1] - c.a2 * y[n - 2];
            expect(y[n]).toBeCloseTo(direct, 9);
        }
    });

    it('starts over after a reset, and holds its state over a missing sample', () => {
        const filter = new ResponseFilter(c);
        const first = signal.slice(0, 50).map((x) => filter.process(x));
        expect(filter.process(Number.NaN)).toBeNaN();
        filter.reset();
        expect(signal.slice(0, 50).map((x) => filter.process(x))).toEqual(first);
    });

    it('can start settled on a constant, with no step', () => {
        const filter = new ResponseFilter(c);
        filter.reset(2);
        const gain = (c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2);
        for (let i = 0; i < 5; i++) expect(filter.process(2)).toBeCloseTo(2 * gain, 9);
    });
});
