import { describe, expect, it } from 'vitest';
import { applyYLimitInput, parseFiniteInput, seedManualYLimits } from './axis';

const limits = { min: -1, max: 1 };

describe('parseFiniteInput', () => {
    it('accepts 0 and negative numbers', () => {
        expect(parseFiniteInput('0')).toBe(0);
        expect(parseFiniteInput(' -2.5 ')).toBe(-2.5);
        expect(parseFiniteInput('1e3')).toBe(1000);
    });

    it('rejects blank and non-numeric text', () => {
        expect(parseFiniteInput('')).toBeNull();
        expect(parseFiniteInput('  ')).toBeNull();
        expect(parseFiniteInput('abc')).toBeNull();
        expect(parseFiniteInput('Infinity')).toBeNull();
    });
});

describe('applyYLimitInput', () => {
    it('keeps a limit of 0 as typed', () => {
        expect(applyYLimitInput(limits, 'min', '0')).toEqual({ min: 0, max: 1 });
        expect(applyYLimitInput(limits, 'max', '0')).toEqual({ min: -1, max: 0 });
    });

    it('rejects a minimum at or above the maximum, and text that is not a number', () => {
        expect(applyYLimitInput(limits, 'min', '1')).toBeNull();
        expect(applyYLimitInput(limits, 'max', '-3')).toBeNull();
        expect(applyYLimitInput(limits, 'min', '')).toBeNull();
    });
});

describe('seedManualYLimits', () => {
    const current = { min: -1, max: 1 };
    it('keeps round auto ranges as they are', () => {
        expect(seedManualYLimits({ low: -2, high: 2 }, current)).toEqual({ min: -2, max: 2 });
        expect(seedManualYLimits({ low: 3.6, high: 3.84 }, current)).toEqual({ min: 3.6, max: 3.84 });
        expect(seedManualYLimits({ low: -500, high: 1500 }, current)).toEqual({ min: -500, max: 1500 });
    });
    it('rounds outward to a sensible precision', () => {
        expect(seedManualYLimits({ low: 0.12345, high: 0.30001 }, current)).toEqual({ min: 0.123, max: 0.301 });
        expect(seedManualYLimits({ low: 101.2345, high: 187.891 }, current)).toEqual({ min: 101.2, max: 187.9 });
        expect(seedManualYLimits({ low: 0.1 + 0.2, high: 0.7 }, current)).toEqual({ min: 0.3, max: 0.7 });
    });
    it('keeps the current limits without a usable range', () => {
        expect(seedManualYLimits(null, current)).toEqual(current);
        expect(seedManualYLimits({ low: 1, high: 1 }, current)).toEqual(current);
        expect(seedManualYLimits({ low: Number.NaN, high: 1 }, current)).toEqual(current);
    });
});
