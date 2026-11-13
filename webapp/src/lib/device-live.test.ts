import { describe, expect, it, vi } from 'vitest';
import {
    DeviceWatch,
    LIVE_STALE_MS,
    PROBE_INTERVAL_MS,
    SparkTrace,
    formatLatest,
    liveState,
    planSparklines,
    sparkCost,
    sparkPath,
    staleAfterMs
} from './device-live';
import { newLabJackConfig } from './labjack-config';

describe('liveState', () => {
    it('follows message arrival and the acquisition flag', () => {
        expect(liveState(true, 0, null, 1000)).toBe('pending');
        expect(liveState(true, 0, null, LIVE_STALE_MS)).toBe('no-data');
        expect(liveState(true, 0, 1000, 1000 + LIVE_STALE_MS - 1)).toBe('recording');
        expect(liveState(true, 0, 1000, 1000 + LIVE_STALE_MS)).toBe('no-data');
        expect(liveState(false, 0, null, 0)).toBe('stopped');
        expect(liveState(false, 0, 1000, 2000)).toBe('recording');
        expect(liveState(false, 0, 1000, 1000 + LIVE_STALE_MS)).toBe('stopped');
        expect(liveState(true, 0, 1000, 9000, 10_000)).toBe('recording');
    });

    it('waits longer for a device that publishes slowly', () => {
        expect(staleAfterMs({ scan_rate_hz: 1000, scans_per_read: 100 })).toBe(LIVE_STALE_MS);
        expect(staleAfterMs({ scan_rate_hz: 1, scans_per_read: 10 })).toBe(25_000);
        expect(staleAfterMs({ scan_rate_hz: 0, scans_per_read: 10 })).toBe(LIVE_STALE_MS);
    });
});

describe('planSparklines', () => {
    const device = (rate: number, channels: number, on = true) => ({
        scan_rate_hz: rate,
        channels_enabled: Array.from({ length: channels }, (_, i) => i),
        labjack_on_off: on
    });

    it('counts at most six channels per device', () => {
        expect(sparkCost(device(2000, 4))).toBe(8000);
        expect(sparkCost(device(2000, 8))).toBe(12_000);
    });

    it('shares 20 kS/s between the devices of a page, in order', () => {
        expect(planSparklines([device(2000, 6)])).toEqual([true]);
        expect(planSparklines([device(2000, 6), device(2000, 4), device(100, 1)])).toEqual([true, true, false]);
        expect(planSparklines([device(2000, 6), device(2000, 6), device(1000, 2), device(100, 0)])).toEqual([
            true,
            false,
            true,
            false
        ]);
        expect(planSparklines([device(100, 2, false)])).toEqual([false]);
    });

    it('counts a device above 2000 Hz at its view rate', () => {
        expect(sparkCost(device(10_000, 6))).toBe(12_000);
        expect(sparkCost(device(5000, 3))).toBeCloseTo(5000);
        expect(sparkCost(device(2500, 2))).toBe(2500);
        expect(planSparklines([device(10_000, 6)])).toEqual([true]);
        expect(planSparklines([device(10_000, 6), device(10_000, 6), device(10_000, 4)])).toEqual([true, false, true]);
    });

    it('counts a device without a view stream at its full rate', () => {
        expect(sparkCost(device(10_000, 6), true)).toBe(60_000);
        expect(sparkCost(device(1000, 2), true)).toBe(2000);
        expect(planSparklines([device(10_000, 6), device(10_000, 1)], undefined, [true, true])).toEqual([false, true]);
        expect(planSparklines([device(10_000, 6), device(10_000, 6)], undefined, [true, false])).toEqual([false, true]);
    });
});

describe('SparkTrace', () => {
    it('keeps the minimum and maximum of each time bucket', () => {
        const trace = new SparkTrace(1000, 10); // 100 ms buckets
        trace.add(0, 10, [1, 5, -2, Number.NaN, 3, 3, 3, 3, 3, 3, 7, 8]);
        expect(trace.points()).toEqual([
            { x: 8, min: -2, max: 5 },
            { x: 9, min: 7, max: 8 }
        ]);
        expect(trace.latest).toBe(8);
    });

    it('slides the window, leaves gaps out and applies the conversion', () => {
        const trace = new SparkTrace(1000, 10);
        trace.add(0, 100, [0, 1, 2], (v) => v * 10);
        trace.add(1150, 100, [4]);
        // Buckets 2..11 are in the window; 0 and 1 fell out, 3..10 are empty.
        expect(trace.points()).toEqual([
            { x: 0, min: 20, max: 20 },
            { x: 9, min: 4, max: 4 }
        ]);
        trace.add(250, 100, [9]); // late, in a bucket that is still in the window
        expect(trace.points()[0]).toEqual({ x: 0, min: 9, max: 20 });
        expect(trace.latest).toBe(4);
    });

    it('never holds more than its buckets, whatever the rate', () => {
        const trace = new SparkTrace();
        const values = Float64Array.from({ length: 100_000 }, (_, i) => Math.sin(i / 50));
        trace.add(1_700_000_000_000, 0.1, values); // 10 s at 10 kHz
        const points = trace.points();
        expect(points).toHaveLength(60);
        expect(points.every((p) => p.min >= -1 && p.max <= 1 && p.min < p.max)).toBe(true);
    });

    it('starts again when the device clock steps back', () => {
        const trace = new SparkTrace(1000, 10);
        trace.add(100_000, 10, [1, 2]);
        trace.add(5000, 10, [3]);
        expect(trace.points()).toEqual([{ x: 9, min: 3, max: 3 }]);
        expect(trace.latest).toBe(3);
    });
});

describe('sparkPath', () => {
    it('scales to the box and restarts after a gap', () => {
        expect(sparkPath([], 100, 20)).toBe('');
        expect(
            sparkPath(
                [
                    { x: 0, min: 0, max: 10 },
                    { x: 1, min: 5, max: 5 },
                    { x: 3, min: 10, max: 10 }
                ],
                100,
                22,
                4
            )
        ).toBe('M12.5 21.0L12.5 1.0L37.5 11.0M87.5 1.0');
        expect(sparkPath([{ x: 0, min: 3, max: 3 }], 100, 20, 4)).toBe('M12.5 10.0');
    });
});

describe('formatLatest', () => {
    it('shows about four significant digits', () => {
        expect(formatLatest(null)).toBe('–');
        expect(formatLatest(12345.6)).toBe('12346');
        expect(formatLatest(123.456)).toBe('123.5');
        expect(formatLatest(-12.3456)).toBe('-12.35');
        expect(formatLatest(0.01234)).toBe('0.012');
        expect(formatLatest(0)).toBe('0.000');
        expect(formatLatest(0.000012)).toBe('1.2e-5');
    });
});

describe('DeviceWatch', () => {
    /** Fake connection that records subscriptions and lets the test deliver to them. */
    function fakeConnection() {
        const subs: { subject: string; max?: number; active: boolean; deliver: () => void }[] = [];
        const connection = {
            subscribe(subject: string, opts: { max?: number; callback: (err: Error | null, msg: { data: Uint8Array }) => void }) {
                const sub = { subject, max: opts.max, active: true, deliver: () => opts.callback(null, { data: new Uint8Array(0) }) };
                subs.push(sub);
                return { unsubscribe: () => void (sub.active = false) };
            }
        };
        return { subs, connection: connection as never };
    }
    const config = () => {
        const c = newLabJackConfig();
        c.sensor_settings.channels_enabled = [0, 1, 2, 3, 4, 5, 6, 7];
        return c;
    };

    it('subscribes to the first six channels for sparklines and unsubscribes on close', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { subs, connection } = fakeConnection();
        let now = 1000;
        const watch = new DeviceWatch(connection, config(), true, () => now);
        expect(subs).toHaveLength(6);
        expect(subs.every((s) => s.max === undefined && /\.ch0[0-5]$/.test(s.subject))).toBe(true);
        expect(watch.rows().map((r) => r.name)).toEqual(['AIN0', 'AIN1', 'AIN2', 'AIN3', 'AIN4', 'AIN5']);
        watch.tick();
        expect(subs).toHaveLength(6);
        now = 1500;
        subs[2].deliver();
        expect(watch.lastMessageAt).toBe(1500);
        watch.close();
        expect(subs.every((s) => !s.active)).toBe(true);
        vi.restoreAllMocks();
    });

    it('probes one channel for one message at a time without sparklines', () => {
        const { subs, connection } = fakeConnection();
        let now = 0;
        const watch = new DeviceWatch(connection, config(), false, () => now);
        expect(subs).toHaveLength(0);
        expect(watch.rows()).toEqual([]);
        watch.tick();
        expect(subs).toHaveLength(1);
        expect(subs[0].max).toBe(1);
        expect(subs[0].subject).toMatch(/\.ch00$/);
        now = PROBE_INTERVAL_MS + 1;
        watch.tick(); // still waiting for the first probe's message
        expect(subs).toHaveLength(1);
        subs[0].deliver();
        expect(watch.lastMessageAt).toBe(now);
        watch.tick(); // the interval since the last probe started has passed
        expect(subs).toHaveLength(2);
        subs[1].deliver();
        watch.tick();
        expect(subs).toHaveLength(2);
        now += PROBE_INTERVAL_MS;
        watch.tick();
        expect(subs).toHaveLength(3);
        watch.close();
        expect(subs[2].active).toBe(false);
    });

    const fast = () => {
        const c = config();
        c.sensor_settings.scan_rate_hz = 10_000;
        return c;
    };

    it('subscribes to the view subjects of a device above 2000 Hz', () => {
        const { subs, connection } = fakeConnection();
        const watch = new DeviceWatch(connection, fast(), true, () => 0);
        expect(watch.source).toBe('view');
        expect(subs.slice(0, 6).every((s) => s.max === undefined && /\.view\.ch0[0-5]$/.test(s.subject))).toBe(true);
        // One message from a live subject shows whether the streamer publishes at all.
        expect(subs).toHaveLength(7);
        expect(subs[6].max).toBe(1);
        expect(subs[6].subject).toMatch(/\.live\.ch00$/);
        expect(new DeviceWatch(fakeConnection().connection, config(), true).source).toBe('live');
        watch.close();
    });

    it('reports a streamer without a view stream once, 3 s after live data', () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { subs, connection } = fakeConnection();
        let now = 0;
        const onNoView = vi.fn();
        const watch = new DeviceWatch(connection, fast(), true, () => now, { onNoView });
        const run = (ms: number) => {
            for (let passed = 0; passed < ms; passed += 250) {
                now += 250;
                watch.tick();
            }
        };
        run(10_000); // silent device
        expect(onNoView).not.toHaveBeenCalled();
        subs[6].deliver();
        run(2750);
        expect(onNoView).not.toHaveBeenCalled();
        run(250);
        expect(onNoView).toHaveBeenCalledTimes(1);
        run(10_000);
        expect(onNoView).toHaveBeenCalledTimes(1);
        watch.close();

        // The owner then watches again at the full rate: live subjects, no sentinel.
        const again = fakeConnection();
        const full = new DeviceWatch(again.connection, fast(), true, () => now, { fullRate: true, onNoView });
        expect(full.source).toBe('live');
        expect(again.subs).toHaveLength(6);
        expect(again.subs.every((s) => /\.live\.ch0[0-5]$/.test(s.subject))).toBe(true);
        vi.restoreAllMocks();
    });

    it('does not report when view data arrives', () => {
        const { subs, connection } = fakeConnection();
        let now = 0;
        const onNoView = vi.fn();
        const watch = new DeviceWatch(connection, fast(), true, () => now, { onNoView });
        subs[6].deliver();
        subs[3].deliver();
        for (let i = 0; i < 40; i++) {
            now += 250;
            watch.tick();
        }
        expect(onNoView).not.toHaveBeenCalled();
        watch.close();
    });

    it('probes the live subject of a fast device without sparklines', () => {
        const { subs, connection } = fakeConnection();
        const watch = new DeviceWatch(connection, fast(), false, () => 0);
        watch.tick();
        expect(subs).toHaveLength(1);
        expect(subs[0].subject).toMatch(/\.live\.ch00$/);
        watch.close();
    });
});
