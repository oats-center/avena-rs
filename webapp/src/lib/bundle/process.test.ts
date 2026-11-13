import { describe, expect, it } from 'vitest';
import { channelsOf } from '../labjack-config';
import { CsvReader } from './csv-reader';
import { buildEvents, detectEvents, EVENT_JOIN_SECONDS, measuredRate, processAll, processChannel, resolveRate } from './process';
import { config, expectedVelocity, FS, G2_SHARE, PULSES, pulsePeaks, START_MS, syntheticCsv } from './test-helpers';

const rows = channelsOf(config.sensor_settings);

function read(csv: string) {
    const reader = new CsvReader();
    reader.push(new TextEncoder().encode(csv));
    return reader.finish();
}

describe('sample rate', () => {
    it('is measured from the median step and checked against the config', () => {
        const times = Float64Array.from({ length: 1000 }, (_, i) => i * 0.5 + (i > 500 ? 300 : 0));
        expect(measuredRate(times)).toBeCloseTo(2000, 6);
        expect(measuredRate(new Float64Array(1))).toBeNull();
        const samples = [{ channel: 0, times, raw: new Float64Array(1000) }];
        expect(resolveRate(2000, samples)).toMatchObject({ fs: 2000, agrees: true });
        expect(resolveRate(1000, samples)).toMatchObject({ fs: 2000, agrees: false, configHz: 1000 });
        expect(resolveRate(1000, [])).toMatchObject({ fs: 1000, measuredHz: null, agrees: true });
    });
});

describe('detectEvents', () => {
    it('needs three channels loud together, or all of fewer', () => {
        const a: [number, number][] = [[0, 100], [5000, 5100]];
        const b: [number, number][] = [[50, 150]];
        expect(detectEvents([a, b])).toEqual([[50, 100]]);
        expect(detectEvents([a, b, [[60, 70]], [[900, 950]]])).toEqual([[60, 70]]);
        expect(detectEvents([a])).toEqual([[0, 5100]]);
        expect(detectEvents([])).toEqual([]);
    });

    it('joins loud moments up to the join time apart', () => {
        const join = EVENT_JOIN_SECONDS * 1000;
        expect(detectEvents([[[0, 10], [10 + join, 20 + join], [40 + 2 * join, 50 + 2 * join]]])).toEqual([
            [0, 20 + join],
            [40 + 2 * join, 50 + 2 * join]
        ]);
    });
});

describe('processing', () => {
    const processed = processAll(read(syntheticCsv().csv), rows, FS);
    const [g1, g2, supply] = processed.channels;

    it('keeps every row, marks the gap and calibrates a plain channel', () => {
        expect(processed.rate).toMatchObject({ fs: FS, agrees: true });
        expect(g1.gaps).toEqual([]);
        expect(g2.gaps).toEqual([10 * FS]);
        expect(g2.times[10 * FS] - g2.times[10 * FS - 1]).toBe(51);
        expect(supply.times.length).toBe(47 * FS);
        expect(supply.geophone).toBeNull();
        expect(supply.plan).toBeNull();
        expect(Array.from(supply.values.subarray(0, 5))).toEqual(Array.from(supply.raw.subarray(0, 5)));
        expect(g2.plan?.highpassHz).toBe(1);
        expect(g1.corrected && g2.corrected).toBe(true);
    });

    it('corrects the geophone response to the true ground velocity', () => {
        const truth = expectedVelocity();
        let worst = 0;
        for (let i = 4 * FS; i < 7 * FS; i++) worst = Math.max(worst, Math.abs(g1.values[i] - truth[i]));
        expect(worst).toBeLessThan(0.02);
    });

    it('finds the four pulses with their windows, peaks and deflection', () => {
        expect(processed.events.map((event) => event.n)).toEqual([1, 2, 3, 4]);
        const truth = pulsePeaks(expectedVelocity());
        processed.events.forEach((event, k) => {
            const at = START_MS + PULSES[k].at * 1000;
            expect(event.loudStartMs).toBeGreaterThan(at - 120);
            expect(event.loudStartMs).toBeLessThan(at + 20);
            expect(event.fromMs).toBe(event.loudStartMs - 500);
            expect(event.toMs).toBe(event.loudEndMs + 1500);
            expect(event.channels.map((part) => part.channel)).toEqual([0, 1, 2]);
            const [first, second, third] = event.channels;
            expect(first.peak! / truth[k].velocity).toBeGreaterThan(0.98);
            expect(first.peak! / truth[k].velocity).toBeLessThan(1.02);
            expect(first.peakDeflection! / truth[k].deflection).toBeGreaterThan(0.95);
            expect(first.peakDeflection! / truth[k].deflection).toBeLessThan(1.05);
            expect(second.peak! / (G2_SHARE * truth[k].velocity)).toBeGreaterThan(0.9);
            expect(second.peak! / (G2_SHARE * truth[k].velocity)).toBeLessThan(1.1);
            expect(second.deflection!.length).toBe(second.hi - second.lo);
            expect(third.deflection).toBeNull();
            expect(third.peak).toBeGreaterThan(1.9);
        });
    });

    it('gives no deflection to a channel with a gap in the window, and drops weak events', () => {
        // A window over G2's gap at 10 s.
        const [event] = buildEvents([g1, g2], [[START_MS + 4900, START_MS + 9800]], FS);
        expect(event.channels[0].deflection).not.toBeNull();
        expect(event.channels[1].deflection).toBeNull();
        expect(event.channels[1].peak).toBeGreaterThan(1);
        // A quiet stretch: the median peak is under the floor.
        expect(buildEvents([g1, g2], [[START_MS + 12000, START_MS + 12100]], FS)).toEqual([]);
    });

    it('finds no events in noise', () => {
        const quiet = processAll(read(syntheticCsv(false).csv), rows, FS);
        expect(quiet.events).toEqual([]);
        expect(quiet.channels[0].quietRms).toBeGreaterThan(0);
    });

    it('drops rows whose time does not advance', () => {
        const times = Float64Array.from([0, 1, 1, 2, 1.5, 3]);
        const raw = Float64Array.from([10, 11, 12, 13, 14, 15]);
        const done = processChannel({ channel: 2, times, raw }, rows[2], FS, false);
        expect(Array.from(done.times)).toEqual([0, 1, 2, 3]);
        expect(Array.from(done.values)).toEqual([10, 11, 13, 15]);
        expect(done.dropped).toBe(2);
    });
});
