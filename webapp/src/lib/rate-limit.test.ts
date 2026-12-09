import { describe, expect, it } from 'vitest';
import { gigabytesPerDay, inputRange, maxScanRate, streamGain } from './rate-limit';

describe('maxScanRate', () => {
    it('returns the datasheet table for 1, 2, 4 and 8 channels', () => {
        const table = (gain: number) => [1, 2, 4, 8].map((channels) => maxScanRate(gain, channels));
        expect(table(1)).toEqual([100000, 50000, 25000, 12500]);
        expect(table(10)).toEqual([100000, 4100, 1400, 585]);
        expect(table(100)).toEqual([100000, 850, 315, 120]);
        expect(table(1000)).toEqual([100000, null, null, null]);
    });

    it('uses the next larger listed count for the counts in between', () => {
        expect(maxScanRate(1, 3)).toBe(25000);
        expect([5, 6, 7].map((channels) => maxScanRate(10, channels))).toEqual([585, 585, 585]);
        expect(maxScanRate(100, 3)).toBe(315);
        expect(maxScanRate(1, 0)).toBe(100000);
    });

    it('scales the 8-channel rate by 8/n above 8 channels', () => {
        expect(maxScanRate(1, 16)).toBe(6250);
        expect(maxScanRate(1, 14)).toBe(7142);
        expect(maxScanRate(10, 12)).toBe(390);
        expect(maxScanRate(1000, 9)).toBeNull();
    });

    it('agrees with what was measured on the bench', () => {
        // 4 channels: gain 10 ran at 1000 Hz and failed at 2000; gain 100 ran at 200 and failed at 400.
        expect(maxScanRate(10, 4)).toBeGreaterThanOrEqual(1000);
        expect(maxScanRate(10, 4)).toBeLessThan(2000);
        expect(maxScanRate(100, 4)).toBeGreaterThanOrEqual(200);
        expect(maxScanRate(100, 4)).toBeLessThan(400);
    });
});

describe('gain', () => {
    it('reads a stored gain the T7 does not offer as 1', () => {
        expect([1, 10, 100, 1000, '10'].map(streamGain)).toEqual([1, 10, 100, 1000, 10]);
        expect([0, 2, -1, NaN, undefined, null, 'x'].map(streamGain)).toEqual([1, 1, 1, 1, 1, 1, 1]);
        expect(maxScanRate(7, 8)).toBe(12500);
    });

    it('gives the input range of each gain', () => {
        expect([1, 10, 100, 1000, 7].map(inputRange)).toEqual(['±10 V', '±1 V', '±0.1 V', '±0.01 V', '±10 V']);
    });
});

describe('gigabytesPerDay', () => {
    it('is rate × channels × 0.84 bytes × 86400 s', () => {
        expect(gigabytesPerDay(500, 6)).toBeCloseTo(0.2177, 4);
        expect(gigabytesPerDay(0, 6)).toBe(0);
        expect(gigabytesPerDay(100, 8, true)).toBeCloseTo(0.3318, 4);
    });
});
