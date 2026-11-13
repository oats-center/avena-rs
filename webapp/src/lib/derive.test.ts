import { describe, expect, it } from 'vitest';
import {
    BASE_SECONDS,
    ResponseFilter,
    correctResponse,
    deflection,
    responseCorrection
} from './derive';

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

describe('deflection', () => {
    const fs = 1000;
    /** One second at rest, a pulse, one second at rest. */
    const pulse = (offset = 0) => {
        const v = new Array<number>(2500).fill(offset);
        // Half a sine of 0.2 s and 5 mm/s: it moves the ground 5 · 0.2 · 2/π mm, and stays there.
        for (let i = 0; i <= 200; i++) v[1000 + i] += 5 * Math.sin((Math.PI * i) / 200);
        return v;
    };

    it('integrates a known pulse to the known displacement, in µm', () => {
        // A full sine returns the ground to where it was, so both ends are at rest.
        const v = new Array<number>(2500).fill(0);
        for (let i = 0; i <= 400; i++) v[1000 + i] = 5 * Math.sin((2 * Math.PI * i) / 400);
        const d = deflection(v, fs)!;
        // ∫ 5 sin(2πt/0.4) dt peaks at 5 · 0.4/π mm halfway.
        expect(d[1200]).toBeCloseTo(((5 * 0.4) / Math.PI) * 1000, 1);
        expect(d[0]).toBeCloseTo(0, 6);
        expect(d[2499]).toBeCloseTo(0, 6);
        expect(d).toHaveLength(2500);
    });

    it('removes a constant offset in the velocity', () => {
        const v = new Array<number>(2500).fill(0);
        for (let i = 0; i <= 400; i++) v[1000 + i] = 5 * Math.sin((2 * Math.PI * i) / 400);
        const clean = deflection(v, fs)!;
        const biased = deflection(v.map((x) => x + 0.25), fs)!;
        for (const i of [0, 700, 1200, 1900, 2499]) expect(biased[i]).toBeCloseTo(clean[i], 6);
    });

    it('gives the numbers of the Python reference (numpy polyfit through both ends)', () => {
        // A one-way pulse on a 0.1 mm/s offset; values from clean_geophones.deflection, × 1000.
        const d = deflection(pulse(0.1), fs)!;
        const reference: [number, number][] = [
            [0, 55.95152713755163],
            [700, -153.7150657530509],
            [1100, 44.778793767356774],
            [1200, 333.12976452659456],
            [2499, -55.95152713755414]
        ];
        for (const [index, value] of reference) expect(d[index]).toBeCloseTo(value, 6);
    });

    it('needs a finite window of at least two base lengths', () => {
        expect(deflection(new Array(799).fill(0), fs)).toBeNull();
        expect(deflection(new Array(800).fill(0), fs)).not.toBeNull();
        const gap = new Array<number>(2000).fill(0);
        gap[900] = Number.NaN;
        expect(deflection(gap, fs)).toBeNull();
        expect(deflection([], fs)).toBeNull();
        expect(deflection(new Array(100).fill(0), 0)).toBeNull();
        expect(BASE_SECONDS).toBe(0.4);
    });
});
