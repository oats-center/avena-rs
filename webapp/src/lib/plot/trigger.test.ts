import { describe, expect, it } from 'vitest';
import { FlatBufferParser } from '../flatbuffer-parser';
import { normalizeCalibration } from '../calibration';
import { ScanMessageQueue, createLiveChannel, drainChannelQueue, type DataPoint } from './stream';
import {
    FRESH_EDGE,
    advanceTrigger,
    findTriggerCrossing,
    triggerRule,
    waitingState,
    type TriggerCapture,
    type TriggerRule,
    type TriggerSettings
} from './trigger';
import { computeValueRange } from './render';
import { FakeStreamer } from './test-helpers';

const parser = new FlatBufferParser();
const identity = normalizeCalibration(undefined);

/** A rising trigger at 0.5 without hysteresis, unless overridden. */
const ruleFor = (settings: Partial<TriggerSettings> = {}, windowSec = 0.01, maxGapMs?: number): TriggerRule =>
    triggerRule({ type: 'rising', level: 0.5, preTriggerPercent: 40, hysteresis: 0, ...settings }, windowSec, 0, maxGapMs);

/** Points 1 ms apart from t = 0. */
const samples = (values: number[]): DataPoint[] => values.map((value, i) => ({ timestamp: i, value }));

/** Index of every sample of `buffer` that fires, with no pre-trigger window or holdoff. */
function firings(buffer: DataPoint[], settings: Partial<TriggerSettings> = {}, maxGapMs?: number): number[] {
    const rule = ruleFor({ ...settings, preTriggerPercent: 0 }, 0.01, maxGapMs);
    const fired: number[] = [];
    let edge = FRESH_EDGE;
    for (let from = 0; ; ) {
        const hit = findTriggerCrossing(buffer, from, rule, edge);
        if (hit.index < 0) return fired;
        fired.push(hit.index);
        edge = hit.edge;
        from = hit.index + 1;
    }
}

/**
 * Feeds a streamer through the queue, decoding and `advanceTrigger`, the same calls the
 * plot page makes on each tick. Returns the last capture and every capture change.
 */
function runTrigger(streamer: FakeStreamer, rule: TriggerRule, messagesPerTick: number, ticks: number, singleShot = true) {
    const queue = new ScanMessageQueue();
    const live = createLiveChannel();
    let state = { acquisition: waitingState(live.buffer, rule), edge: FRESH_EDGE };
    const history: TriggerCapture[] = [];
    const all: DataPoint[] = [];

    for (let t = 0; t < ticks; t++) {
        for (let m = 0; m < messagesPerTick; m++) {
            queue.push(0, { payload: streamer.nextBatch().payload, receivedAt: 0 });
        }
        drainChannelQueue(queue, 0, live, (p) => parser.parse(p), identity, 1_000_000, (start, reset, chunk) => {
            all.push(...chunk);
            const next = advanceTrigger(state, singleShot, rule, live.buffer, start, reset, chunk);
            if ('capture' in next.acquisition && next.acquisition !== state.acquisition) history.push(next.acquisition.capture);
            state = next;
        });
    }
    return { capture: history.length > 0 ? history[history.length - 1] : null, history, all };
}

/** One channel fed by hand with samples 1 ms apart, starting at t = 1000. */
function bench(rule: TriggerRule, singleShot = false) {
    const buffer: DataPoint[] = [];
    let state = { acquisition: waitingState(buffer, rule), edge: FRESH_EDGE };
    let clock = 1000;
    return {
        get kind() {
            return state.acquisition.kind;
        },
        get capture(): TriggerCapture | null {
            return 'capture' in state.acquisition ? state.acquisition.capture : null;
        },
        /** What the Arm button does. */
        arm() {
            state = { acquisition: waitingState(buffer, rule), edge: FRESH_EDGE };
        },
        /** Lets `ms` pass without samples. */
        skip(ms: number) {
            clock += ms;
        },
        /** Appends a batch; `resetTo` first empties the buffer and restarts the clock there. */
        push(values: number[], resetTo?: number) {
            const reset = resetTo !== undefined;
            if (reset) {
                buffer.length = 0;
                clock = resetTo;
            }
            const chunk = values.map((value) => ({ timestamp: clock++, value }));
            buffer.push(...chunk);
            state = advanceTrigger(state, singleShot, rule, buffer, buffer.length - chunk.length, reset, chunk);
        }
    };
}

const low = (n: number) => new Array<number>(n).fill(0);
const high = (n: number) => new Array<number>(n).fill(1);

describe('triggerRule', () => {
    const settings: TriggerSettings = { type: 'rising', level: 2, preTriggerPercent: 40, hysteresis: null };
    it('splits the X window at the trigger position', () => {
        expect(triggerRule(settings, 2, 0)).toMatchObject({ preWindowSec: 0.8, postWindowSec: 1.2 });
        expect(triggerRule({ ...settings, preTriggerPercent: 0 }, 2, 0)).toMatchObject({ preWindowSec: 0, postWindowSec: 2 });
        const late = triggerRule({ ...settings, preTriggerPercent: 120 }, 2, 0);
        expect(late.preWindowSec).toBeCloseTo(1.9);
        expect(late.postWindowSec).toBeCloseTo(0.1);
    });
    it('uses 1 % of the span as hysteresis unless one is set', () => {
        expect(triggerRule(settings, 1, 10).hysteresis).toBeCloseTo(0.1);
        expect(triggerRule(settings, 1, 0).hysteresis).toBe(1e-9);
        expect(triggerRule({ ...settings, hysteresis: 0.25 }, 1, 10).hysteresis).toBe(0.25);
    });
});

describe('findTriggerCrossing', () => {
    it('does not fire before the pre-trigger window is buffered, nor across a NaN', () => {
        const rule = ruleFor({ preTriggerPercent: 50 }, 0.04); // pre = 20 ms
        const at = (values: number[]) => values.map((value, i) => ({ timestamp: i * 10, value }));
        // The crossing at t=10 is too early and is used up; the one at t=50 fires.
        expect(findTriggerCrossing(at([0, 1, 1, 0, 0, 1]), 0, rule, FRESH_EDGE).index).toBe(5);
        // A missing sample right before it hides how the signal got there.
        expect(findTriggerCrossing(at([0, 1, 1, 0, Number.NaN, 1]), 0, rule, FRESH_EDGE).index).toBe(-1);
        expect(findTriggerCrossing(at([0, 1, 1, 0, Number.NaN, 0, 1]), 0, rule, FRESH_EDGE).index).toBe(6);
    });

    it('honours the holdoff', () => {
        const buffer = samples([0, 1, 0, 1]);
        const rule = ruleFor({ preTriggerPercent: 0 });
        expect(findTriggerCrossing(buffer, 0, rule, { ...FRESH_EDGE, notBefore: 1 }).index).toBe(3);
        expect(findTriggerCrossing(buffer, 0, rule, { ...FRESH_EDGE, notBefore: 3 }).index).toBe(-1);
    });

    it('fires on a falling edge', () => {
        expect(firings(samples([0, 1, 1, 0.2, 1, 0]), { type: 'falling' })).toEqual([3, 5]);
    });

    it('never fires on a sample exactly at the level', () => {
        expect(firings(samples([0, 0.5, 0.5, 0.6]))).toEqual([3]);
        expect(firings(samples([1, 0.5, 0.5, 0.4]), { type: 'falling' })).toEqual([3]);
        // With a band, sitting at the level does not prime either.
        expect(firings(samples([0.5, 0.6]), { hysteresis: 1e-9 })).toEqual([]);
        expect(firings(samples([0.5, 0.4]), { type: 'falling', hysteresis: 1e-9 })).toEqual([]);
    });

    it('fires once per excursion through the hysteresis band, not on noise around the level', () => {
        const noisy = samples([0, 0.6, 0.45, 0.55, 0.48, 0.52, 0.3, 0.45, 0.55, 0.45, 0.55]);
        expect(firings(noisy, { hysteresis: 0 })).toEqual([1, 3, 5, 8, 10]);
        expect(firings(noisy, { hysteresis: 0.1 })).toEqual([1, 8]);
        const mirrored = noisy.map((p) => ({ ...p, value: 1 - p.value }));
        expect(firings(mirrored, { type: 'falling', hysteresis: 0.1 })).toEqual([1, 8]);
    });

    it('needs a new crossing when the signal is already past the level', () => {
        expect(firings(samples([1, 1, 1]))).toEqual([]);
        expect(firings(samples([1, 1, 0, 1]))).toEqual([3]);
    });

    it('does not take a level change across a long gap for a crossing', () => {
        const buffer: DataPoint[] = [
            { timestamp: 0, value: 0 },
            { timestamp: 100, value: 1 },
            { timestamp: 101, value: 0 },
            { timestamp: 102, value: 1 }
        ];
        expect(firings(buffer, {}, 2.5)).toEqual([3]);
        // Two samples apart (one missing sample's worth of time) is still a crossing.
        expect(firings([{ timestamp: 0, value: 0 }, { timestamp: 2, value: 1 }], {}, 2.5)).toEqual([1]);
    });

    it('carries the primed state from one call to the next', () => {
        const rule = ruleFor({ preTriggerPercent: 0, hysteresis: 0.1 });
        const buffer = samples([0.3, 0.45]);
        const first = findTriggerCrossing(buffer, 0, rule, FRESH_EDGE);
        expect(first).toMatchObject({ index: -1, edge: { primed: true, lastTime: 1 } });
        buffer.push({ timestamp: 2, value: 0.6 });
        expect(findTriggerCrossing(buffer, 2, rule, first.edge).index).toBe(2);
        expect(findTriggerCrossing(buffer, 2, rule, FRESH_EDGE).index).toBe(-1);
    });
});

describe('trigger capture from the stream', () => {
    // A slow ramp that crosses 0.5 once: value(k) = k / 1000 - 0.5 at 2 kHz crosses
    // at sample 1001 (the first value above 0.5 is at k = 1001).
    const ramp = (k: number) => k / 1000 - 0.5;
    // 40 % of a 0.5 s window: pre = 0.2 s = 400 samples, post = 0.3 s = 600 samples.
    const rule = ruleFor({}, 0.5);

    it('captures exactly the samples in [trigger - pre, trigger + post] across message boundaries', () => {
        const streamer = new FakeStreamer(2000, 100, 1_790_000_000_000_000_000n, ramp);
        const { capture, all } = runTrigger(streamer, rule, 22, 3);
        expect(capture).not.toBeNull();
        const c = capture!;
        expect(c.complete).toBe(true);
        expect(c.triggerTime).toBe(all[1001].timestamp);

        const expected = all.filter((p) => p.timestamp >= c.startTime && p.timestamp <= c.endTime);
        expect(c.data).toEqual(expected);
        expect(c.data.length).toBe(400 + 1 + 600);
        for (let i = 1; i < c.data.length; i++) expect(c.data[i].timestamp).toBeGreaterThan(c.data[i - 1].timestamp);
    });

    it('computes the y range from all captured samples, including those after the trigger', () => {
        const streamer = new FakeStreamer(2000, 100, 1_790_000_000_000_000_000n, ramp);
        const { capture } = runTrigger(streamer, rule, 22, 3);
        const range = computeValueRange(capture!.data)!;
        // Ramp values in the window: first at sample 601, last at sample 1601.
        expect(range.min).toBeCloseTo(0.101, 9);
        expect(range.max).toBeCloseTo(1.101, 9);
    });

    it('is still collecting, with only the samples so far, until a sample reaches the window end', () => {
        const step = (k: number) => (k >= 250 ? 1 : 0);
        const centred = ruleFor({ preTriggerPercent: 50 }, 2);
        const partial = runTrigger(new FakeStreamer(100, 100, 1_790_000_000_000_000_000n, step), centred, 3, 1);
        expect(partial.capture!.complete).toBe(false);
        expect(partial.capture!.data.length).toBe(100 + 1 + 49); // 1 s pre + trigger + samples 251..299 so far
        const full = runTrigger(new FakeStreamer(100, 100, 1_790_000_000_000_000_000n, step), centred, 4, 1);
        expect(full.capture!.complete).toBe(true);
        expect(full.capture!.data.length).toBe(100 + 1 + 100);
    });

    it('normal mode: each capture holds exactly its window, and the next trigger waits for the previous window to end', () => {
        // Square wave: 0 for 150 samples, 1 for 150 samples, at 2 kHz (period 0.15 s).
        const square = (k: number) => (Math.floor(k / 150) % 2 === 1 ? 1 : 0);
        // 20 % of 0.25 s: pre = 100 samples, post = 400 samples.
        const streamer = new FakeStreamer(2000, 100, 1_790_000_000_000_000_000n, square);
        const { history, all } = runTrigger(streamer, ruleFor({ preTriggerPercent: 20 }, 0.25), 21, 4, false);

        const completed = history.filter((c) => c.complete);
        expect(completed.length).toBeGreaterThan(3);
        let previousEnd = Number.NEGATIVE_INFINITY;
        for (const c of completed) {
            const expected = all.filter((p) => p.timestamp >= c.startTime && p.timestamp <= c.endTime);
            expect(c.data).toEqual(expected);
            expect(c.triggerTime).toBeGreaterThan(previousEnd);
            previousEnd = c.endTime;
        }
        // Rising edges are at samples 150, 450, 750, ...; the edge 0.15 s after a trigger falls
        // inside its 0.2 s post window, so every other edge fires.
        const edgeSamples = completed.map((c) => all.findIndex((p) => p.timestamp === c.triggerTime));
        for (const k of edgeSamples) expect(k % 600).toBe(150);
    });

    it('single-shot mode keeps the first capture', () => {
        const square = (k: number) => (Math.floor(k / 150) % 2 === 1 ? 1 : 0);
        const streamer = new FakeStreamer(2000, 100, 1_790_000_000_000_000_000n, square);
        const { capture, history, all } = runTrigger(streamer, ruleFor({ preTriggerPercent: 20 }, 0.0625), 21, 3, true);
        expect(capture!.complete).toBe(true);
        expect(all.findIndex((p) => p.timestamp === capture!.triggerTime)).toBe(150);
        expect(new Set(history.map((c) => c.triggerTime)).size).toBe(1);
    });

    it('captures a falling edge end to end', () => {
        const square = (k: number) => (Math.floor(k / 150) % 2 === 1 ? 0 : 1);
        const streamer = new FakeStreamer(2000, 100, 1_790_000_000_000_000_000n, square);
        const { capture, all } = runTrigger(streamer, ruleFor({ type: 'falling', preTriggerPercent: 50 }, 0.05), 5, 1, true);
        const k = all.findIndex((p) => p.timestamp === capture!.triggerTime);
        expect(k).toBe(150);
        const c = capture!;
        expect(c.complete).toBe(true);
        expect(c.data).toEqual(all.filter((p) => p.timestamp >= c.startTime && p.timestamp <= c.endTime));
        expect(c.data.length).toBeGreaterThanOrEqual(100);
        for (const p of c.data) expect(p.value).toBe(p.timestamp < c.triggerTime ? 1 : 0);
    });
});

describe('advanceTrigger', () => {
    // 40 % of 10 ms at 1 kHz: 4 samples before the trigger, 6 after.
    const rule = ruleFor();

    it('goes from pre-buffering to armed, collecting and holding', () => {
        const scope = bench(rule, true);
        expect(scope.kind).toBe('prebuffering');
        scope.push(low(3));
        expect(scope.kind).toBe('prebuffering');
        scope.push(low(3));
        expect(scope.kind).toBe('armed');
        scope.push(high(3));
        expect(scope.kind).toBe('collecting');
        expect(scope.capture!.data.length).toBe(4 + 1 + 2);
        scope.push(high(5));
        expect(scope.kind).toBe('holding');
        expect(scope.capture!.data.map((p) => p.value)).toEqual([...low(4), ...high(7)]);
    });

    it('fires on a crossing that straddles two batches', () => {
        const scope = bench(rule);
        scope.push(low(6));
        scope.push(high(1));
        expect(scope.capture!.triggerTime).toBe(1006);
    });

    it('normal mode triggers again after a backward timeline reset', () => {
        const scope = bench(rule);
        scope.push([...low(6), ...high(8)]);
        expect(scope.kind).toBe('holding');
        expect(scope.capture!.triggerTime).toBe(1006);
        // The box clock jumps back: the old holdoff (t = 1012) is in the new timeline's future.
        scope.push(low(6), 100);
        expect(scope.capture!.triggerTime).toBe(1006);
        scope.push(high(8));
        expect(scope.kind).toBe('holding');
        expect(scope.capture!.triggerTime).toBe(106);
        scope.push([...low(6), ...high(8)]);
        expect(scope.capture!.triggerTime).toBe(120);
    });

    it('single-shot holds a complete capture through a reset and triggers after arming', () => {
        const scope = bench(rule, true);
        scope.push([...low(6), ...high(8)]);
        const held = scope.capture;
        scope.push([...low(6), ...high(8)], 100);
        expect(scope.kind).toBe('holding');
        expect(scope.capture).toBe(held);
        scope.arm();
        scope.push([...low(6), ...high(8)]);
        expect(scope.kind).toBe('holding');
        expect(scope.capture!.triggerTime).toBe(120);
    });

    it.each([true, false])('discards a capture cut short by a reset and arms again (single-shot %s)', (singleShot) => {
        const scope = bench(rule, singleShot);
        scope.push([...low(6), ...high(2)]);
        expect(scope.kind).toBe('collecting');
        scope.push(low(3), 100);
        expect(scope.kind).toBe('prebuffering');
        expect(scope.capture).toBeNull();
        scope.push([...low(3), ...high(8)]);
        expect(scope.kind).toBe('holding');
        expect(scope.capture!.triggerTime).toBe(106);
        expect(scope.capture!.data.map((p) => p.timestamp)).toEqual([102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112]);
    });

    it('needs a new crossing after arming while the signal is above the level', () => {
        const scope = bench(rule, true);
        scope.push([...low(6), ...high(8)]);
        scope.arm();
        scope.push(high(20));
        expect(scope.kind).toBe('armed');
        scope.push([...low(2), ...high(8)]);
        expect(scope.capture!.triggerTime).toBe(1036);
    });

    it('does not fire on the first samples after a long gap', () => {
        const scope = bench(ruleFor({}, 0.01, 2.5));
        scope.push(low(6));
        scope.skip(500);
        scope.push(high(8));
        expect(scope.capture).toBeNull();
        scope.push([...low(2), ...high(8)]);
        expect(scope.capture!.triggerTime).toBe(1516);
    });

    it('places the trigger at the start of the window at 0 % and near its end at 95 %', () => {
        const start = bench(ruleFor({ preTriggerPercent: 0 }, 0.02));
        start.push([0, ...high(30)]);
        expect(start.capture!.triggerTime).toBe(1001);
        expect(start.capture).toMatchObject({ preWindowSec: 0, startTime: 1001, endTime: 1021, complete: true });
        expect(start.capture!.data.length).toBe(21);
        expect(start.capture!.data[0].timestamp).toBe(1001);

        const end = bench(ruleFor({ preTriggerPercent: 95 }, 0.1)); // 95 ms before, 5 ms after
        end.push([...low(50), ...high(10), ...low(50)]);
        expect(end.capture).toBeNull(); // the crossing at 50 ms came before the pre-trigger window was full
        end.push(high(10));
        expect(end.capture!.triggerTime).toBe(1110);
        expect(end.capture!.data.length).toBe(95 + 1 + 5);
        expect(end.capture!.data[0].timestamp).toBe(1015);
    });

    it('with several crossings in one batch, normal shows the last complete window and single-shot the first', () => {
        // Rising edges at samples 50, 150, ..., 950; each 10 ms window ends before the next edge.
        const batch = Array.from({ length: 1000 }, (_, k) => (Math.floor(k / 50) % 2 === 1 ? 1 : 0));
        const normal = bench(rule);
        normal.push(batch);
        expect(normal.kind).toBe('holding');
        expect(normal.capture!.triggerTime).toBe(1950);
        expect(normal.capture!.data.map((p) => p.value)).toEqual([...low(4), ...high(7)]);

        const single = bench(rule, true);
        single.push(batch);
        expect(single.kind).toBe('holding');
        expect(single.capture!.triggerTime).toBe(1050);
    });
});
