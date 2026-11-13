import { describe, expect, it } from 'vitest';
import type { DataPoint } from './stream';
import {
    computeValueRange,
    downsampleMinMax,
    fitTimeTicks,
    fitYRange,
    formatAxisValue,
    formatClock,
    formatCursorSpan,
    formatTimeTick,
    latestFinitePoint,
    nearestPoint,
    selectTimeWindow,
    splitAtGaps,
    stableYRange,
    timeAxisTicks,
    valueAxisTicks,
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
    it('fits the Y range to the data with 10 % to spare on each side', () => {
        const small = fitYRange({ min: -0.01, max: 0.01 });
        expect(small.low).toBeCloseTo(-0.012, 12);
        expect(small.high).toBeCloseTo(0.012, 12);
        const offset = fitYRange({ min: 2, max: 7 });
        expect(offset.low).toBeCloseTo(1.5, 12);
        expect(offset.high).toBeCloseTo(7.5, 12);
    });
    it('gives a flat signal a small range around its value', () => {
        const zero = fitYRange({ min: 0, max: 0 });
        expect(zero.high - zero.low).toBeCloseTo(1.2e-5, 12);
        const flat = fitYRange({ min: 250, max: 250 });
        expect(flat.low).toBeLessThan(250);
        expect(flat.high - flat.low).toBeCloseTo(0.03, 9);
    });
    it('widens the drawn range at once and narrows it only for a clearly smaller signal', () => {
        const drawn = { low: -1.2, high: 1.2 };
        expect(stableYRange(null, drawn)).toBe(drawn);
        // A little smaller, or a little different every frame: nothing moves.
        expect(stableYRange(drawn, { low: -1.1, high: 1.15 })).toBe(drawn);
        expect(stableYRange(drawn, { low: -0.9, high: 0.9 })).toBe(drawn);
        // Larger on one side: that side moves, now.
        expect(stableYRange(drawn, { low: -1.1, high: 3 })).toEqual({ low: -1.2, high: 3 });
        // Under 70 % of what is drawn: fit again.
        const quiet = { low: -0.012, high: 0.012 };
        expect(stableYRange(drawn, quiet)).toBe(quiet);
        expect(stableYRange(drawn, { low: 0.5, high: 1.1 })).toEqual({ low: 0.5, high: 1.1 });
    });
    it('puts value ticks on round steps inside the range', () => {
        expect(valueAxisTicks(-0.012, 0.012, 5)).toEqual({ step: 0.01, values: [-0.01, 0, 0.01] });
        expect(valueAxisTicks(1.5, 7.5, 5)).toEqual({ step: 2, values: [2, 4, 6] });
        expect(valueAxisTicks(-1, 1, 5)).toEqual({ step: 0.5, values: [-1, -0.5, 0, 0.5, 1] });
        expect(valueAxisTicks(-1, 1, 3).values).toEqual([-1, 0, 1]);
    });
    it('labels ticks with the decimals their step needs', () => {
        expect(formatAxisValue(-5, 5)).toBe('−5');
        expect(formatAxisValue(0.98, 0.01)).toBe('0.98');
        expect(formatAxisValue(-0.0001, 0.5)).toBe('0.00');
    });
    it('formats the time between two cursors with its frequency', () => {
        expect(formatCursorSpan(0.0124)).toBe('Δt 12.4 ms · 80.6 Hz');
        expect(formatCursorSpan(-0.25)).toBe('Δt 250 ms · 4 Hz');
        expect(formatCursorSpan(2.5)).toBe('Δt 2.500 s · 0.4 Hz');
        expect(formatCursorSpan(0.0004)).toBe('Δt 0.4 ms · 2500 Hz');
        expect(formatCursorSpan(0)).toBe('Δt 0.0 ms');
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

    it('never lets labels overlap, the end labels with their unit included', () => {
        for (const width of [200, 240, 300, 340, 420, 700, 1100]) {
            for (const [start, end] of [[-0.1, 0], [-0.5, 0], [-1, 0], [-5, 0], [-30, 0], [-0.04, 0.06], [-2, 3], [-12, 18]]) {
                const axis = fitTimeTicks(start, end, width, measure);
                expect(axis.values.length).toBeGreaterThanOrEqual(2);
                // Label boxes as ScopePlot draws them: centred on the tick, the two at
                // the edges of the plot drawn inward, the first and last with the unit.
                const boxes = axis.values.map((value, i, all) => {
                    const x = ((value - start) / (end - start)) * width;
                    const text = formatTimeTick(value, axis.step, axis.unit) + (i === 0 || i === all.length - 1 ? ` ${axis.unit}` : '');
                    const w = measure(text);
                    const left = x < 24 ? x : width - x < 24 ? x - w : x - w / 2;
                    return { left, right: left + w };
                });
                for (let i = 1; i < boxes.length; i++) {
                    expect(boxes[i].left - boxes[i - 1].right, `${width}px ${start}..${end}`).toBeGreaterThanOrEqual(4);
                }
            }
        }
    });

    it('takes ticks away at phone width instead of crowding them', () => {
        // 0.1 s on a 260 px plot: six ticks 52 px apart would put "−80" under "−100 ms".
        const axis = fitTimeTicks(-0.1, 0, 260, measure);
        expect(axis.values).toEqual([-0.1, -0.05, 0]);
    });

    it('returns the plain ticks for an empty range or width', () => {
        expect(fitTimeTicks(0, 0, 300, measure).values).toEqual([]);
        expect(fitTimeTicks(-1, 0, 0, measure)).toEqual(timeAxisTicks(-1, 0, 2));
    });
});
