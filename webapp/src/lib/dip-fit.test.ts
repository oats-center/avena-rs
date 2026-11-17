import { describe, expect, it } from 'vitest';
import { ACCEPT_RESIDUAL, fitDips, type DipChain } from './dip-fit';
import { gauss, pulse, shown } from './dip-fit-test-signal';

const chain = (fs: number): DipChain => ({ fs, f0: 10, damping: 0.7, correctionFloorHz: 8, highpassHz: 0, lowpassHz: 0 });
describe('fitDips', () => {
    it('finds the depth of FWD-like drops at 2 kHz and 10 kHz', () => {
        for (const fs of [2000, 10000]) {
            const drops = [
                { at: 1.0, depth: 37 },
                { at: 2.0, depth: 45 },
                { at: 3.0, depth: 53 }
            ];
            const ground = (t: number) => drops.reduce((sum, d) => sum + pulse(d.depth, d.at, 0.017, 2.5)(t), 0);
            const fit = fitDips(shown(ground, fs, 4), chain(fs))!;
            expect(fit.dips.map((dip) => dip.shape)).toEqual(['pulse', 'pulse', 'pulse']);
            fit.dips.forEach((dip, i) => {
                expect(Math.abs(dip.depth / drops[i].depth - 1)).toBeLessThan(0.03);
                expect(Math.abs(dip.at - drops[i].at)).toBeLessThan(0.003);
                expect(dip.residual).toBeLessThan(ACCEPT_RESIDUAL);
            });
            expect(fit.peak).toBeCloseTo(Math.max(...fit.dips.map((dip) => Math.abs(dip.depth))), 9);
            expect(fit.curve).toHaveLength(4 * fs);
            // The curve is the deflection itself.
            const i = Math.round((3.0 + 0.017) * fs);
            expect(Math.abs(fit.curve[i] / ground(i / fs) - 1)).toBeLessThan(0.03);
        }
    });

    it('finds a wheel-like dip at 500 Hz, with its width', () => {
        const fit = fitDips(shown(gauss(200, 2.5, 0.065), 500, 5, { offset: 0.2, hum: 0.05, noise: 0.03 }), chain(500))!;
        expect(fit.dips).toHaveLength(1);
        const [dip] = fit.dips;
        expect(dip.shape).toBe('gauss');
        expect(Math.abs(dip.depth / 200 - 1)).toBeLessThan(0.05);
        expect(Math.abs(dip.width / 0.065 - 1)).toBeLessThan(0.05);
        expect(Math.abs(dip.at - 2.5)).toBeLessThan(0.01);
    });

    it('goes through the channel high-pass and low-pass as the data did', () => {
        const fs = 2000;
        const raw = shown(pulse(40, 1, 0.017, 2.5), fs, 3, { offset: 0, hum: 0, noise: 0.005 });
        // A causal 1 Hz high-pass and 100 Hz low-pass, as a channel's noise filters would apply.
        const run = (c: { b0: number; b1: number; b2: number; a1: number; a2: number }, x: Float64Array) => {
            let z1 = 0;
            let z2 = 0;
            return x.map((v) => {
                const y = c.b0 * v + z1;
                z1 = c.b1 * v - c.a1 * y + z2;
                z2 = c.b2 * v - c.a2 * y;
                return y;
            });
        };
        const cookbook = (kind: 'highpass' | 'lowpass', f: number) => {
            const w0 = (2 * Math.PI * f) / fs;
            const alpha = Math.sin(w0) / Math.SQRT2;
            const a0 = 1 + alpha;
            const edge = kind === 'lowpass' ? (1 - Math.cos(w0)) / 2 : (1 + Math.cos(w0)) / 2;
            const mid = kind === 'lowpass' ? 1 - Math.cos(w0) : -(1 + Math.cos(w0));
            return { b0: edge / a0, b1: mid / a0, b2: edge / a0, a1: (-2 * Math.cos(w0)) / a0, a2: (1 - alpha) / a0 };
        };
        const filtered = run(cookbook('lowpass', 100), run(cookbook('highpass', 1), raw));
        const fit = fitDips(filtered, { ...chain(fs), highpassHz: 1, lowpassHz: 100 })!;
        expect(Math.abs(fit.dips[0].depth / 40 - 1)).toBeLessThan(0.03);
    });

    it('has no deflection in noise and hum alone', () => {
        expect(fitDips(shown(() => 0, 500, 5, { offset: 0.2, hum: 0.2, noise: 0.05 }), chain(500))).toBeNull();
        expect(fitDips(shown(() => 0, 2000, 5), chain(2000))).toBeNull();
    });

    it('needs a finite window of at least 0.2 s', () => {
        const values = shown(pulse(40, 1, 0.017, 2.5), 2000, 3);
        values[100] = Number.NaN;
        expect(fitDips(values, chain(2000))).toBeNull();
        expect(fitDips(new Float64Array(99), chain(500))).toBeNull();
        expect(fitDips(new Float64Array(1000), { ...chain(500), fs: 0 })).toBeNull();
    });

    it('does not fit a pulse too close to the end of the window', () => {
        expect(fitDips(shown(pulse(40, 0.02, 0.017, 2.5), 2000, 2), chain(2000))).toBeNull();
    });
});
