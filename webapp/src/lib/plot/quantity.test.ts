import { describe, expect, it } from 'vitest';
import { normalizeCalibration } from '../calibration';
import { FLOOR_HZ, ResponseFilter, correctResponse, responseCorrection } from '../derive';
import type { ChannelFilterSettings } from '../filter-settings';
import { FlatBufferParser } from '../flatbuffer-parser';
import type { FilterPlan } from '../filters';
import { gauss, shown } from '../dip-fit-test-signal';
import { LiveChannelFilter } from './live-filter';
import {
    LiveResponseCorrection,
    captureDipFit,
    deflectionAvailable,
    dipChain,
    deflectionTrace,
    geophoneResponse,
    peakOf
} from './quantity';
import { ScanMessageQueue, createLiveChannel, drainChannelQueue, type DataPoint } from './stream';
import { FakeStreamer } from './test-helpers';
import { plotChannels } from './units';

const geophone = normalizeCalibration({ type: 'linear', a: 1000 / 28.4, b: 0, unit: 'mm/s', f0: 4.5, damping: 0.56 });

describe('geophoneResponse', () => {
    it('reads the parameters of a geophone, with defaults for what is not stored', () => {
        expect(geophoneResponse({ format: 'geophone', calibration: geophone })).toEqual({ f0: 4.5, damping: 0.56 });
        const bare = normalizeCalibration({ type: 'linear', a: 35, b: 0, unit: 'mm/s' });
        expect(geophoneResponse({ format: 'geophone', calibration: bare })).toEqual({ f0: 10, damping: 0.7 });
    });

    it('is null for anything that is not a geophone in mm/s', () => {
        expect(geophoneResponse({ format: 'strain', calibration: geophone })).toBeNull();
        expect(geophoneResponse({ format: 'geophone', calibration: { type: 'identity' } })).toBeNull();
        expect(geophoneResponse({ format: 'geophone', calibration: { ...geophone, unit: 'm/s' } as typeof geophone })).toBeNull();
        expect(geophoneResponse({ format: 'geophone', calibration: { ...geophone, f0: 0 } as typeof geophone })).toBeNull();
    });

    it('marks the geophone channels of a config', () => {
        const channels = plotChannels({
            channels_enabled: [0, 1],
            data_formats: ['geophone', 'voltage'],
            calibrations: { '0': geophone }
        });
        expect(channels.map((channel) => channel.geophone)).toEqual([true, false]);
    });
});

describe('deflectionAvailable', () => {
    it('needs a trigger mode and a window of two base lengths', () => {
        expect(deflectionAvailable(false, 5)).toBe(false);
        expect(deflectionAvailable(true, 0.1)).toBe(false);
        expect(deflectionAvailable(true, 1)).toBe(true);
    });
});

describe('LiveResponseCorrection', () => {
    const points = (values: number[], start = 0, stepMs = 0.5): DataPoint[] =>
        values.map((value, i) => ({ timestamp: start + i * stepMs, value }));
    const wave = Array.from({ length: 400 }, (_, i) => Math.sin(i / 9));
    const c = responseCorrection(2000, 10, 0.7);

    it('corrects values in place, the same in any chunking', () => {
        const whole = points(wave);
        new LiveResponseCorrection(10, 0.7).apply(whole, 0.5, false);
        expect(whole.map((point) => point.value)).toEqual(Array.from(correctResponse(wave, c)));

        const chunked = points(wave);
        const correction = new LiveResponseCorrection(10, 0.7);
        for (let start = 0; start < chunked.length; start += 64) correction.apply(chunked.slice(start, start + 64), 0.5, false);
        expect(chunked.map((point) => point.value)).toEqual(whole.map((point) => point.value));
    });

    it('starts settled on an offset instead of with a step', () => {
        const flat = points(new Array<number>(50).fill(2));
        new LiveResponseCorrection(10, 0.7).apply(flat, 0.5, false);
        const gain = (c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2);
        for (const point of flat) expect(point.value).toBeCloseTo(2 * gain, 9);
    });

    it('holds its state over a missing sample and starts over after a long gap', () => {
        const reference = new ResponseFilter(c);
        reference.reset(wave[0]);
        const expected = wave.map((x, i) => (i === 100 ? Number.NaN : reference.process(x)));
        const run = points(wave.map((x, i) => (i === 100 ? Number.NaN : x)));
        const correction = new LiveResponseCorrection(10, 0.7);
        correction.apply(run, 0.5, false);
        expect(run.map((point) => point.value)).toEqual(expected);

        // A gap marker, then data 50 ms later: the filter is settled on the new value.
        const after = [{ timestamp: 200.5, value: Number.NaN }, ...points([1, 1, 1], 250)];
        correction.apply(after, 0.5, false);
        const gain = (c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2);
        expect(after[0].value).toBeNaN();
        expect(after[1].value).toBeCloseTo(gain, 9);
        expect(after[3].value).toBeCloseTo(gain, 9);
    });

    it('starts over on reset and at another sample rate', () => {
        const correction = new LiveResponseCorrection(10, 0.7);
        const first = points(wave);
        correction.apply(first, 0.5, false);
        correction.reset();
        const again = points(wave, 10_000);
        correction.apply(again, 0.5, false);
        expect(again.map((point) => point.value)).toEqual(first.map((point) => point.value));

        const slow = points(wave, 20_000, 2);
        correction.apply(slow, 2, false);
        const reference = new ResponseFilter(responseCorrection(500, 10, 0.7));
        reference.reset(wave[0]);
        expect(slow.map((point) => point.value)).toEqual(wave.map((x) => reference.process(x)));
    });

    it('does not correct below the geophone when its natural frequency is under the floor', () => {
        expect(4.5).toBeLessThan(FLOOR_HZ);
        const run = points(wave);
        new LiveResponseCorrection(4.5, 0.7).apply(run, 0.5, false);
        run.forEach((point, i) => expect(point.value).toBeCloseTo(wave[i], 9));
    });

    it('leaves the values alone at a sample rate too low for the corners', () => {
        const run = points(wave, 0, 50);
        new LiveResponseCorrection(10, 0.7).apply(run, 50, false);
        expect(run.map((point) => point.value)).toEqual(wave);
    });

    it('corrects filtered and unfiltered values of a channel with noise filters, after the filters', () => {
        const parser = new FlatBufferParser();
        const settings: ChannelFilterSettings = { despike: false, remove_10hz: false, remove_11_9hz: false, highpass_hz: 1, lowpass_hz: 0 };
        const identity = normalizeCalibration(undefined);
        const feed = (correction: LiveResponseCorrection | null, showFiltered: boolean) => {
            const streamer = new FakeStreamer(2000, 100, undefined, (k) => 0.2 + Math.sin(k / 9));
            const queue = new ScanMessageQueue(1000);
            for (let b = 0; b < 6; b++) queue.push(0, { payload: streamer.nextBatch().payload, receivedAt: 0 });
            const live = createLiveChannel();
            const filter = new LiveChannelFilter(settings, identity);
            filter.showFiltered = showFiltered;
            const seen: number[] = [];
            drainChannelQueue(queue, 0, live, (payload) => parser.parse(payload), identity, 1_000_000,
                (_start, _reset, chunk) => seen.push(...chunk.map((point) => point.value)), Number.POSITIVE_INFINITY, filter, correction);
            return { buffer: live.buffer, seen };
        };
        const plain = feed(null, true).buffer;
        const corrected = feed(new LiveResponseCorrection(10, 0.7), true);
        const raw = feed(new LiveResponseCorrection(10, 0.7), false).buffer;
        expect(corrected.buffer).toHaveLength(600);

        const onFiltered = new ResponseFilter(c);
        const onUnfiltered = new ResponseFilter(c);
        onFiltered.reset(plain[0].filtered!);
        onUnfiltered.reset(plain[0].unfiltered!);
        plain.forEach((point, i) => {
            const filtered = onFiltered.process(point.filtered!);
            const unfiltered = onUnfiltered.process(point.unfiltered!);
            expect(corrected.buffer[i].filtered).toBeCloseTo(filtered, 12);
            expect(corrected.buffer[i].unfiltered).toBeCloseTo(unfiltered, 12);
            expect(corrected.buffer[i].value).toBe(corrected.buffer[i].filtered);
            expect(raw[i].value).toBe(raw[i].unfiltered);
            expect(raw[i].value).toBeCloseTo(unfiltered, 12);
        });
        // The trigger logic sees the corrected values.
        expect(corrected.seen).toEqual(corrected.buffer.map((point) => point.value));
    });
});

describe('capture deflection', () => {
    const fs = 1000;
    const capture = (values: ArrayLike<number>): DataPoint[] => Array.from(values, (value, i) => ({ timestamp: 5000 + (i * 1000) / fs, value }));
    const response = { f0: 10, damping: 0.7 };
    const velocity = shown(gauss(200, 2, 0.065), fs, 4, { offset: 0.1, hum: 0.02, noise: 0.01 });

    it('fits the dip of a capture at the rate of its own sample times', () => {
        const points = capture(velocity);
        const fit = captureDipFit(points, response, null)!;
        expect(fit.curve).toHaveLength(points.length);
        expect(Math.abs(fit.peak / 200 - 1)).toBeLessThan(0.05);
        const trace = deflectionTrace(points, fit.curve);
        expect(trace[2000]).toEqual({ timestamp: 7000, value: fit.curve[2000] });
        expect(trace).toHaveLength(points.length);
    });

    it('is null for a capture with a missing sample, too few samples or no dip', () => {
        expect(captureDipFit(capture(velocity.map((v, i) => (i === 300 ? Number.NaN : v))), response, null)).toBeNull();
        expect(captureDipFit([], response, null)).toBeNull();
        expect(captureDipFit(capture([1]), response, null)).toBeNull();
        expect(captureDipFit(capture(shown(() => 0, fs, 4)), response, null)).toBeNull();
    });

    it('describes what the values went through', () => {
        const plan = { highpassHz: 1, lowpassHz: 100 } as FilterPlan;
        expect(dipChain(response, 1000, plan)).toEqual({ fs: 1000, f0: 10, damping: 0.7, correctionFloorHz: FLOOR_HZ, highpassHz: 1, lowpassHz: 100 });
        // Below four times the corners the correction does not run.
        expect(dipChain(response, 30, null)).toEqual({ fs: 30, f0: 10, damping: 0.7, correctionFloorHz: null, highpassHz: 0, lowpassHz: 0 });
        expect(dipChain({ f0: 4.5, damping: 0.56 }, 1000, null).correctionFloorHz).toBe(4.5);
    });

    it('finds the peak of any list', () => {
        expect(peakOf([1, -7, 3])).toBe(7);
        expect(peakOf([])).toBe(0);
    });
});
