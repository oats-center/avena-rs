import { describe, expect, it } from 'vitest';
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
    const subscriptions: { subject: string; sub: ReturnType<typeof feedable<{ data: Uint8Array }>> }[] = [];
    const statuses = feedable<{ type: string }>();
    let end!: (err?: Error) => void;
    const closed = new Promise<void | Error>((resolve) => (end = resolve));
    const connection = {
        subscribe(subject: string) {
            const sub = feedable<{ data: Uint8Array }>();
            subscriptions.push({ subject, sub });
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
