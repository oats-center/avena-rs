import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeLabJackConfig } from '../labjack-config';
import type { NatsService } from '../nats.svelte';
import { LiveFeed } from './live-feed.svelte';
import { FakeStreamer } from './test-helpers';

const config = normalizeLabJackConfig({
    labjack_name: 'LJ2', asset_number: 1456, site_id: 'i69', box_id: 'i69-mu1', source_id: 'i69-lj2',
    sensor_settings: { channels_enabled: [0, 1, 2], scan_rate_hz: 1000, scans_per_read: 10 }
})!;
const subject = (channel: number) => `avenars.i69.i69-mu1.i69-lj2.live.ch0${channel}`;

/** An async iterable the test feeds by hand; `stop` ends it. */
function feedable<T>() {
    const queued: T[] = [];
    let wake: (() => void) | null = null;
    let stopped = false;
    return {
        get stopped() {
            return stopped;
        },
        push(item: T) {
            queued.push(item);
            wake?.();
        },
        stop() {
            stopped = true;
            wake?.();
        },
        unsubscribe() {
            this.stop();
        },
        async *[Symbol.asyncIterator]() {
            while (true) {
                if (queued.length > 0) yield queued.shift()!;
                else if (stopped) return;
                else await new Promise<void>((resolve) => (wake = resolve));
            }
        }
    };
}

/** Fake connection recording every subscription by subject, in the order made. */
function fakeService() {
    const subscriptions: { subject: string; sub: ReturnType<typeof feedable<{ data: Uint8Array }>>; max?: number; deliver: () => void }[] = [];
    const statuses = feedable<{ type: string }>();
    let end!: (err?: Error) => void;
    const closed = new Promise<void | Error>((resolve) => (end = resolve));
    const connection = {
        subscribe(subject: string, opts?: { max?: number; callback?: (err: Error | null, msg: { data: Uint8Array }) => void }) {
            const sub = feedable<{ data: Uint8Array }>();
            subscriptions.push({ subject, sub, max: opts?.max, deliver: () => opts?.callback?.(null, { data: new Uint8Array(0) }) });
            return sub;
        },
        status: () => statuses,
        closed: () => closed
    };
    const open = () => subscriptions.filter((s) => !s.sub.stopped).map((s) => s.subject);
    return { service: { connection } as unknown as NatsService, subscriptions, statuses, end, open };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('LiveFeed', () => {
    it('subscribes only the selected channels and follows the selection', () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, config);
        expect(feed.connection).toBe('connecting');
        expect(Array.from(feed.views.keys())).toEqual([0, 1, 2]);
        expect(fake.open()).toEqual([]);

        feed.select(new Set([0, 1, 7]));
        expect(feed.connection).toBe('connected');
        expect(fake.open()).toEqual([subject(0), subject(1)]);

        feed.select(new Set([1, 2]));
        expect(fake.open()).toEqual([subject(1), subject(2)]);
        // Channel 1 kept its subscription; it was not made again.
        expect(fake.subscriptions).toHaveLength(3);

        feed.close();
        expect(fake.open()).toEqual([]);
        expect(fake.statuses.stopped).toBe(true);
    });

    it('decodes every message of a channel in arrival order, across turns and pumps', async () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, config);
        feed.select(new Set([0, 1]));
        const streams = [new FakeStreamer(1000, 10), new FakeStreamer(1000, 10, undefined, (k) => -k)];
        const expected: number[][] = [[], []];
        // 120 messages per channel, interleaved: more than two decode turns each.
        for (let i = 0; i < 120; i++) {
            for (const channel of [0, 1]) {
                const { fields, payload } = streams[channel].nextBatch();
                expected[channel].push(...fields.values);
                fake.subscriptions[channel].sub.push({ data: payload });
            }
        }
        await settle();

        feed.pump(0);
        // One turn: 50 messages of 10 samples for each channel, none starved.
        expect(feed.views.get(0)!.live.buffer).toHaveLength(500);
        expect(feed.views.get(1)!.live.buffer).toHaveLength(500);
        expect(feed.views.get(0)!.liveData.length).toBeGreaterThan(0);
        expect(feed.views.get(0)!.streamStatus).toEqual({ dropped: 0, gaps: 0, resets: 0, skipped: 0, decodeErrors: 0 });
        feed.pump(1000);

        for (const channel of [0, 1]) {
            const buffer = feed.views.get(channel)!.live.buffer;
            expect(buffer.map((point) => point.value)).toEqual(expected[channel]);
            expect(buffer.every((point, i) => i === 0 || point.timestamp > buffer[i - 1].timestamp)).toBe(true);
            expect(feed.views.get(channel)!.live.stats.messages).toBe(120);
        }
        expect(feed.views.get(2)!.live.buffer).toHaveLength(0);
    });

    it('starts a fresh trace when a channel is selected again and ignores its old subscription', async () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, config);
        const stream = new FakeStreamer(1000, 10);
        feed.select(new Set([0]));
        fake.subscriptions[0].sub.push({ data: stream.nextBatch().payload });
        await settle();
        feed.pump(10);
        expect(feed.views.get(0)!.live.buffer).toHaveLength(10);

        feed.select(new Set());
        expect(feed.views.get(0)!.live.buffer).toHaveLength(0);
        feed.select(new Set([0]));
        fake.subscriptions[1].sub.push({ data: stream.nextBatch().payload });
        await settle();
        feed.pump(10);
        expect(feed.views.get(0)!.live.buffer).toHaveLength(10);
        expect(feed.views.get(0)!.live.stats.messages).toBe(1);
    });

    it('keeps the views and the scope of the feed it replaces', () => {
        const first = new LiveFeed(fakeService().service, config);
        first.select(new Set([0, 1]));
        const view = first.views.get(1)!;
        view.yRange = { min: -2, max: 2 };
        first.scope.setMode('trigger_normal');
        first.scope.commitLevel('2.5');
        first.scope.setWindow(5);
        first.close();

        const second = new LiveFeed(fakeService().service, config, first);
        second.select(new Set([1]));
        expect(second.views.get(1)).toBe(view);
        expect(second.scope).toBe(first.scope);
        expect(second.scope.mode).toBe('trigger_normal');
        expect(second.scope.trigger.level).toBe(2.5);
        expect(second.scope.windowSec).toBe(5);
        expect(second.scope.shown).toEqual([1]);
        expect(second.scope.source).toBe(1);
    });

    it('runs the shared trigger on decoded data and publishes one capture for all channels', async () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, config);
        feed.select(new Set([0, 1]));
        expect(feed.scope.windowSec).toBe(1);
        feed.scope.setWindow(0.1);
        feed.scope.setMode('trigger_single');
        // A step from -1 to 1 after 100 ms, on both channels.
        const streams = [0, 1].map(() => new FakeStreamer(1000, 10, undefined, (k) => (k < 100 ? -1 : 1)));
        for (let i = 0; i < 30; i++) {
            for (const channel of [0, 1]) fake.subscriptions[channel].sub.push({ data: streams[channel].nextBatch().payload });
        }
        await settle();
        feed.pump(1000);
        expect(feed.scope.status).toBe('held');
        const frame = feed.scope.frame!;
        expect(frame.data.get(0)).toHaveLength(101);
        expect(frame.data.get(1)!.map((point) => point.timestamp)).toEqual(frame.data.get(0)!.map((point) => point.timestamp));
        expect(feed.views.get(1)!.latest).toBe(1);
    });

    it('follows the connection state and reports a lost connection, but not its own close', async () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, config);
        feed.select(new Set([0]));
        fake.statuses.push({ type: 'disconnect' });
        await settle();
        expect(feed.connection).toBe('reconnecting');
        fake.statuses.push({ type: 'reconnect' });
        await settle();
        expect(feed.connection).toBe('connected');
        fake.end(new Error('authorization violation'));
        await settle();
        expect(feed.connection).toBe('disconnected');
        expect(feed.lostReason).toBe('authorization violation');

        const other = fakeService();
        const closing = new LiveFeed(other.service, config);
        closing.select(new Set([0]));
        closing.close();
        other.end();
        await settle();
        expect(closing.connection).toBe('connected');
        expect(closing.lostReason).toBe('');
    });
});

describe('LiveFeed on a device above 2000 Hz', () => {
    const fast = normalizeLabJackConfig({
        labjack_name: 'LJ2', asset_number: 1456, site_id: 'i69', box_id: 'i69-mu1', source_id: 'i69-lj2',
        sensor_settings: {
            channels_enabled: [0, 1, 2],
            scan_rate_hz: 10_000,
            scans_per_read: 100,
            data_formats: ['voltage', 'voltage', 'geophone'],
            calibrations: { '2': { type: 'linear', a: 35, b: 0, unit: 'mm/s', f0: 4.5, damping: 0.56 } },
            // 2 kHz low-pass: runs on 10 kHz data, not on a 2 kHz view stream.
            filters: { '0': { lowpass_hz: 2000 }, '1': { lowpass_hz: 100 } }
        }
    })!;
    const view = (channel: number) => `avenars.i69.i69-mu1.i69-lj2.view.ch0${channel}`;
    /** A view stream as the streamer sends it: 10 kHz decimated by 5, 20 samples per message. */
    const viewStreamer = (valueAt?: (k: number) => number) => new FakeStreamer(2000, 20, undefined, valueAt);

    afterEach(() => vi.restoreAllMocks());

    it('subscribes the view subjects and runs the live path at the view rate', async () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, fast);
        expect(feed.source).toBe('view');
        expect(feed.sourceReason).toBe('rate');
        expect(feed.liveRateHz).toBe(2000);
        // 1000 samples per window at 2 kHz is 0.5 s: the 0.1 s preset, as for any 2 kHz device.
        expect(feed.scope.windowSec).toBe(0.1);
        expect(feed.views.get(0)!.filter).toBeNull();
        expect(feed.views.get(1)!.filter).not.toBeNull();

        feed.select(new Set([1, 2]));
        // The two view subjects, plus one message from a live subject as proof of life.
        expect(fake.open()).toEqual([view(1), view(2), subject(1)]);
        expect(fake.subscriptions[2].max).toBe(1);

        const streams = [viewStreamer(), viewStreamer()];
        for (let i = 0; i < 400; i++) {
            fake.subscriptions[0].sub.push({ data: streams[0].nextBatch().payload });
            fake.subscriptions[1].sub.push({ data: streams[1].nextBatch().payload });
        }
        await settle();
        feed.scope.setWindow(1);
        feed.pump(5000);
        expect(fake.open()).toEqual([view(1), view(2)]);
        expect(feed.source).toBe('view');
        expect(feed.liveRateHz).toBe(2000);
        // Filters and the geophone correction were designed for the 2 kHz of the data.
        expect((feed.views.get(1)!.filter as unknown as { plan: { fs: number } }).plan.fs).toBe(2000);
        expect((feed.views.get(2)!.correction as unknown as { intervalMs: number }).intervalMs).toBe(0.5);
        // The buffer is sized for 2 kHz: 1.25 windows of 1 s plus headroom, not 12,500 points.
        const buffer = feed.views.get(2)!.live.buffer;
        expect(buffer.length).toBe(Math.ceil(2000 * 1.25 * 1.1) + 200);
        expect(buffer[1].timestamp - buffer[0].timestamp).toBeCloseTo(0.5, 2);
        expect(feed.views.get(2)!.streamStatus).toEqual({ dropped: 0, gaps: 0, resets: 0, skipped: 0, decodeErrors: 0 });
    });

    it('takes a capture from view data with the right time axis and sample count', async () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, fast);
        feed.select(new Set([0]));
        feed.scope.setMode('trigger_single');
        // A step from -1 to 1 at sample 400 of the view stream, 200 ms into it.
        const stream = viewStreamer((k) => (k < 400 ? -1 : 1));
        const startMs = stream.timeOfSampleMs(1_790_000_000_000_000_000n, 0);
        for (let i = 0; i < 40; i++) fake.subscriptions[0].sub.push({ data: stream.nextBatch().payload });
        await settle();
        feed.pump(1000);
        expect(feed.scope.status).toBe('held');
        const points = feed.scope.frame!.data.get(0)!;
        // 0.1 s at 2 kHz: 200 intervals, 201 samples, 0.5 ms apart, 40 % before the trigger.
        expect(points).toHaveLength(201);
        expect(points[points.length - 1].timestamp - points[0].timestamp).toBeCloseTo(100, 2);
        expect(points.every((point, i) => i === 0 || Math.abs(point.timestamp - points[i - 1].timestamp - 0.5) < 1e-3)).toBe(true);
        const crossing = points.findIndex((point) => point.value === 1);
        expect(points[crossing].timestamp - startMs).toBeCloseTo(200, 2);
        expect(crossing).toBeGreaterThanOrEqual(79);
        expect(crossing).toBeLessThanOrEqual(81);
    });

    it('measures the lag of view data', async () => {
        let now = 5_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, fast);
        feed.select(new Set([0]));
        const stream = viewStreamer();
        fake.subscriptions[0].sub.push({ data: stream.nextBatch().payload });
        await settle();
        feed.pump(100);
        expect(feed.lagMs).toBe(0);
        // 2.4 s pass and only 10 ms of data arrive: the plot is about 2.4 s behind.
        now += 2400;
        fake.subscriptions[0].sub.push({ data: stream.nextBatch().payload });
        await new Promise((resolve) => setTimeout(resolve, 50));
        feed.pump(100);
        expect(feed.lagMs).toBe(2400);
    });

    it('adopts the rate of the messages when it is not the expected one', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, fast);
        feed.select(new Set([0]));
        // A streamer that decimates by 10.
        const stream = new FakeStreamer(1000, 10);
        for (let i = 0; i < 3; i++) fake.subscriptions[0].sub.push({ data: stream.nextBatch().payload });
        await settle();
        feed.pump(100);
        expect(feed.liveRateHz).toBe(1000);
        expect(feed.source).toBe('view');
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it('goes back to the live subjects once when live data arrives and no view data', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        let now = 5_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, fast);
        feed.select(new Set([0, 1]));
        feed.scope.setWindow(30);
        const advance = (ms: number) => {
            for (let passed = 0; passed < ms; passed += 250) {
                now += 250;
                feed.pump(0);
            }
        };
        // A silent device: nothing to fall back to.
        advance(10_000);
        expect(feed.source).toBe('view');
        // The streamer publishes live data. While the connection is down no time counts.
        fake.subscriptions[2].deliver();
        advance(2000);
        fake.statuses.push({ type: 'disconnect' });
        await settle();
        advance(5000);
        fake.statuses.push({ type: 'reconnect' });
        await settle();
        advance(2750);
        expect(feed.source).toBe('view');
        expect(fake.open().slice(0, 2)).toEqual([view(0), view(1)]);

        advance(500);
        expect(feed.source).toBe('live');
        expect(feed.sourceReason).toBe('no-view-data');
        expect(feed.liveRateHz).toBe(10_000);
        expect(fake.open()).toEqual([subject(0), subject(1)]);
        expect(feed.scope.shown).toEqual([0, 1]);
        // The 2 kHz low-pass can run at the full rate; 30 s still fits the buffer at 10 kHz.
        expect(feed.views.get(0)!.filter).not.toBeNull();
        expect(feed.scope.windowSec).toBe(30);
        expect(warn).toHaveBeenCalledTimes(1);

        // Full-rate data now plots, and nothing switches again.
        const stream = new FakeStreamer(10_000, 100);
        const live = fake.subscriptions.filter((s) => s.subject === subject(0) && !s.sub.stopped)[0];
        for (let i = 0; i < 5; i++) live.sub.push({ data: stream.nextBatch().payload });
        await settle();
        advance(10_000);
        expect(feed.views.get(1)!.live.buffer).toHaveLength(0);
        expect(feed.views.get(0)!.live.stats.messages).toBe(5);
        expect(feed.liveRateHz).toBe(10_000);
        expect(fake.open()).toEqual([subject(0), subject(1)]);
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it('stays on the view subjects once a view message arrived', async () => {
        let now = 5_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, fast);
        feed.select(new Set([0]));
        fake.subscriptions[1].deliver();
        fake.subscriptions[0].sub.push({ data: viewStreamer().nextBatch().payload });
        await settle();
        for (let i = 0; i < 40; i++) {
            now += 250;
            feed.pump(0);
        }
        expect(feed.source).toBe('view');
        expect(fake.open()).toEqual([view(0)]);
    });
});

describe('LiveFeed at 2000 Hz or below', () => {
    it('uses the live subjects at the configured rate and never looks for a view stream', () => {
        const fake = fakeService();
        const feed = new LiveFeed(fake.service, config);
        feed.select(new Set([0]));
        expect(feed.source).toBe('live');
        expect(feed.liveRateHz).toBe(1000);
        expect(fake.open()).toEqual([subject(0)]);
    });
});
