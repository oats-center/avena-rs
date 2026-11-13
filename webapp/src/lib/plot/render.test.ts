import { describe, expect, it } from 'vitest';
import type { DataPoint } from './stream';
import {
    autoYRange,
    computeValueRange,
    downsampleMinMax,
    fitTimeTicks,
    formatAxisValue,
    formatClock,
    formatTimeTick,
    latestFinitePoint,
    nearestPoint,
    selectTimeWindow,
    splitAtGaps,
    timeAxisTicks,
    valueStats
} from './render';

const series = (values: number[], step = 1): DataPoint[] => values.map((value, i) => ({ timestamp: i * step, value }));

describe('render helpers', () => {
    it('computes the range of finite values only', () => {
        expect(computeValueRange(series([1, Number.NaN, -3, 250]))).toEqual({ min: -3, max: 250 });
        expect(computeValueRange(series([Number.NaN]))).toBeNull();
    });

    it('splits the trace at NaN gaps instead of bridging them', () => {
        const segments = splitAtGaps(series([1, 2, Number.NaN, Number.NaN, 3, 4, Number.NaN]));
        expect(segments.map((s) => s.map((p) => p.value))).toEqual([[1, 2], [3, 4]]);
    });

    it('keeps gaps and extremes when downsampling', () => {
        const values: number[] = [];
        for (let i = 0; i < 1000; i++) values.push(i === 500 ? Number.NaN : i === 250 ? 99 : Math.sin(i));
        const reduced = downsampleMinMax(series(values), 50);
        expect(reduced.length).toBeLessThanOrEqual(50 * 2 + 3);
        expect(reduced.some((p) => p.value === 99)).toBe(true);
        const segments = splitAtGaps(reduced);
        expect(segments.length).toBe(2);
        expect(segments[0][segments[0].length - 1].timestamp).toBeLessThan(500);
        expect(segments[1][0].timestamp).toBeGreaterThan(500);
        for (let i = 1; i < reduced.length; i++) expect(reduced[i].timestamp).toBeGreaterThan(reduced[i - 1].timestamp);
    });

    it('selects a time window with optional edge neighbors', () => {
        const data = series([0, 1, 2, 3, 4, 5], 10);
        expect(selectTimeWindow(data, 15, 35).map((p) => p.timestamp)).toEqual([20, 30]);
        expect(selectTimeWindow(data, 15, 35, true).map((p) => p.timestamp)).toEqual([10, 20, 30, 40]);
    });

    it('finds the latest present value', () => {
        expect(latestFinitePoint(series([1, 2, Number.NaN]))?.value).toBe(2);
        expect(latestFinitePoint([])).toBeNull();
    });
});

describe('time axis ticks', () => {
    it('anchors trigger-view ticks at 0 with a round step', () => {
        const ticks = timeAxisTicks(-6.7, 10, 11);
        expect(ticks.step).toBe(2);
        expect(ticks.values).toEqual([-6, -4, -2, 0, 2, 4, 6, 8, 10]);
        expect(ticks.unit).toBe('s');
    });

    it('never labels a tick -0', () => {
        const ticks = timeAxisTicks(-0.04, 0.06, 11);
        expect(ticks.unit).toBe('ms');
        const labels = ticks.values.map((v) => formatTimeTick(v, ticks.step, ticks.unit));
        expect(labels).toContain('0');
        expect(labels.some((l) => l.startsWith('-0'))).toBe(false);
        expect(formatTimeTick(-1e-12, 0.5, 's')).toBe('0.0');
    });

    it('keeps the tick count within the limit and ticks evenly spaced', () => {
        for (const [start, end, max] of [[-1, 0, 11], [-12.5, 0, 8], [-0.4, 0.6, 6], [-3, 7, 4]] as const) {
            const ticks = timeAxisTicks(start, end, max);
            expect(ticks.values.length).toBeLessThanOrEqual(max);
            expect(ticks.values.length).toBeGreaterThanOrEqual(2);
            for (let i = 1; i < ticks.values.length; i++) {
                expect(ticks.values[i] - ticks.values[i - 1]).toBeCloseTo(ticks.step, 9);
            }
            for (const v of ticks.values) {
                expect(Math.abs(v / ticks.step - Math.round(v / ticks.step))).toBeLessThan(1e-9);
            }
        }
    });

    it('formats with decimals that match the step', () => {
        expect(formatTimeTick(-0.2, 0.2, 's')).toBe('-0.2');
        expect(formatTimeTick(1, 0.5, 's')).toBe('1.0');
        expect(formatTimeTick(-0.02, 0.01, 'ms')).toBe('-20');
        expect(formatTimeTick(0.0025, 0.0005, 'ms')).toBe('2.5');
    });
});

describe('value axis and readouts', () => {
    it('picks a round Y range that covers the data', () => {
        expect(autoYRange({ min: -4.8, max: 4.9 }, 4)).toEqual({ low: -10, high: 10, step: 5 });
        expect(autoYRange({ min: 2, max: 2 }, 4)).toEqual({ low: 1.96, high: 2.04, step: 0.02 });
    });
    it('labels ticks with the decimals their step needs', () => {
        expect(formatAxisValue(-5, 5)).toBe('−5');
        expect(formatAxisValue(0.98, 0.01)).toBe('0.98');
        expect(formatAxisValue(-0.0001, 0.5)).toBe('0.00');
    });
    it('formats a clock time to the millisecond', () => {
        expect(formatClock(new Date(2026, 0, 2, 3, 4, 5, 67).getTime())).toBe('03:04:05.067');
    });
    it('finds the sample nearest to a time', () => {
        const data = [10, 20, 30].map((timestamp) => ({ timestamp, value: timestamp }));
        expect(nearestPoint([], 5)).toBeNull();
        expect(nearestPoint(data, 0)?.value).toBe(10);
        expect(nearestPoint(data, 24)?.value).toBe(20);
        expect(nearestPoint(data, 26)?.value).toBe(30);
        expect(nearestPoint(data, 99)?.value).toBe(30);
    });
    it('computes min, max and peak of a time window', () => {
        const data = [1, -7, Number.NaN, 3, 9].map((value, i) => ({ timestamp: i, value }));
        expect(valueStats(data, 0, 3)).toEqual({ min: -7, max: 3, peak: 7 });
        expect(valueStats(data, 2, 2)).toBeNull();
    });
    it('downsamples an index range without copying the rest', () => {
        const data = Array.from({ length: 1000 }, (_, i) => ({ timestamp: i, value: i }));
        const reduced = downsampleMinMax(data, 10, 100, 900);
        expect(reduced[0].value).toBe(100);
        expect(reduced[reduced.length - 1].value).toBe(899);
        expect(reduced.length).toBeLessThanOrEqual(20);
        expect(downsampleMinMax(data, 10, 5, 9).map((point) => point.value)).toEqual([5, 6, 7, 8]);
    });
});

describe('fitTimeTicks', () => {
    // About 7.5 px per character, like 13 px Inter.
    const measure = (label: string) => label.length * 7.5;

    it('keeps the preferred spacing on a wide axis', () => {
        const wide = fitTimeTicks(-0.5, 0, 1000, measure);
        expect(wide).toEqual(timeAxisTicks(-0.5, 0, Math.floor(1000 / 70) + 1));
    });

    it('adds ticks on a narrow axis where only the two ends would show', () => {
        expect(timeAxisTicks(-0.5, 0, Math.floor(180 / 70) + 1).values).toEqual([-0.5, 0]);
        const narrow = fitTimeTicks(-0.5, 0, 180, measure);
        expect(narrow.values.length).toBeGreaterThanOrEqual(3);
        expect(narrow.values).toContain(0);
    });

    it('never lets labels overlap', () => {
        for (const width of [60, 120, 180, 240, 300]) {
            for (const [start, end] of [[-0.5, 0], [-1, 0], [-0.05, 0], [-0.3, 0.5], [-10, 0]]) {
                const axis = fitTimeTicks(start, end, width, measure);
                const base = timeAxisTicks(start, end, Math.max(2, Math.floor(width / 70) + 1));
                if (axis.values.length === base.values.length) continue;
                const spacing = (width * axis.step) / (end - start);
                const widest = Math.max(...axis.values.map((v) => measure(formatTimeTick(v, axis.step, axis.unit))));
                expect(widest + 12).toBeLessThanOrEqual(spacing);
            }
        }
    });

    it('returns the plain ticks for an empty range or width', () => {
        expect(fitTimeTicks(0, 0, 300, measure).values).toEqual([]);
        expect(fitTimeTicks(-1, 0, 0, measure)).toEqual(timeAxisTicks(-1, 0, 2));
    });
});
